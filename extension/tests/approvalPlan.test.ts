import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  advanceCountdown,
  approvalPolicyFromSettings,
  clampCountdownMs,
  classifyRisk,
  describeCountdownBatch,
  highRiskNames,
  resolveApprovalPlan,
  resolveTier,
  type ApprovalPolicy,
} from '../src/shared/approvalPlan.ts';
import { DEFAULT_BRIDGE_SETTINGS, type ParsedToolCall } from '../src/shared/types.ts';

function call(name: string, id = name): ParsedToolCall {
  return { id, name, arguments: {}, rawBlock: `<anima_call name="${name}">{}</anima_call>` };
}

function policy(patch: Partial<ApprovalPolicy> = {}): ApprovalPolicy {
  return {
    mode: 'countdown',
    confirmHighRisk: false,
    readOnlyInstant: true,
    countdownMs: 3000,
    highRiskCountdownMs: 10000,
    ...patch,
  };
}

test('classifyRisk separates read-only, write, and high-risk tools', () => {
  assert.equal(classifyRisk('read_file'), 'read-only');
  assert.equal(classifyRisk('read_image'), 'read-only');
  assert.equal(classifyRisk('search_code'), 'read-only');
  assert.equal(classifyRisk('write_file'), 'write');
  assert.equal(classifyRisk('exec_command'), 'high-risk');
  assert.equal(classifyRisk('delete_file'), 'high-risk');
  // Forged and upstream tools are unknown here and must not skip the undo window.
  assert.equal(classifyRisk('github.create_issue'), 'write');
  assert.equal(classifyRisk('sys_info'), 'write');
});

test('manual mode keeps every call behind an explicit click', () => {
  const plan = resolveApprovalPlan(
    [call('read_file'), call('write_file'), call('exec_command')],
    policy({ mode: 'manual' }),
  );
  assert.equal(plan.instant.length, 0);
  assert.equal(plan.countdown, null);
  assert.deepEqual(plan.manual.map(c => c.name), ['read_file', 'write_file', 'exec_command']);
});

test('countdown mode graduates delay by risk and skips read-only tools', () => {
  const plan = resolveApprovalPlan(
    [call('read_file'), call('list_dir'), call('write_file'), call('edit_file')],
    policy(),
  );
  assert.deepEqual(plan.instant.map(c => c.name), ['read_file', 'list_dir']);
  assert.deepEqual(plan.countdown?.calls.map(c => c.name), ['write_file', 'edit_file']);
  assert.equal(plan.countdown?.delayMs, 3000);
  assert.equal(plan.manual.length, 0);
});

test('a mixed countdown batch waits for its slowest member', () => {
  const plan = resolveApprovalPlan([call('write_file'), call('exec_command')], policy());
  assert.deepEqual(plan.countdown?.calls.map(c => c.name), ['write_file', 'exec_command']);
  assert.equal(plan.countdown?.delayMs, 10000);
});

test('readOnlyInstant=false puts read-only tools back into the countdown batch', () => {
  const plan = resolveApprovalPlan([call('read_file')], policy({ readOnlyInstant: false }));
  assert.equal(plan.instant.length, 0);
  assert.deepEqual(plan.countdown?.calls.map(c => c.name), ['read_file']);
  assert.equal(plan.countdown?.delayMs, 3000);
});

test('the high-risk guard outranks both countdown and instant mode', () => {
  for (const mode of ['countdown', 'instant'] as const) {
    const plan = resolveApprovalPlan(
      [call('write_file'), call('forge_tool')],
      policy({ mode, confirmHighRisk: true }),
    );
    assert.deepEqual(plan.manual.map(c => c.name), ['forge_tool'], `mode=${mode}`);
    assert.equal(plan.manual.length, 1, `mode=${mode}`);
  }
});

test('instant mode runs everything the high-risk guard does not hold back', () => {
  const plan = resolveApprovalPlan(
    [call('read_file'), call('write_file'), call('delete_file')],
    policy({ mode: 'instant' }),
  );
  assert.deepEqual(plan.instant.map(c => c.name), ['read_file', 'write_file', 'delete_file']);
  assert.equal(plan.countdown, null);
  assert.equal(plan.manual.length, 0);
});

test('legacy autoExecute profiles map onto the new modes without behaviour drift', () => {
  // autoExecute:true + confirmHighRisk:true  ->  low-risk instant, high-risk manual
  const guarded = resolveApprovalPlan(
    [call('write_file'), call('exec_command')],
    policy({ mode: 'instant', confirmHighRisk: true }),
  );
  assert.deepEqual(guarded.instant.map(c => c.name), ['write_file']);
  assert.deepEqual(guarded.manual.map(c => c.name), ['exec_command']);

  // autoExecute:true + confirmHighRisk:false  ->  everything instant
  const open = resolveApprovalPlan(
    [call('write_file'), call('exec_command')],
    policy({ mode: 'instant', confirmHighRisk: false }),
  );
  assert.equal(open.instant.length, 2);
  assert.equal(open.manual.length, 0);
});

test('countdown durations are clamped and fall back on garbage input', () => {
  assert.equal(clampCountdownMs(3000, 3000), 3000);
  assert.equal(clampCountdownMs(10, 3000), 1000);
  assert.equal(clampCountdownMs(999999, 3000), 60000);
  assert.equal(clampCountdownMs('4500', 3000), 4500);
  assert.equal(clampCountdownMs('', 3000), 3000);
  assert.equal(clampCountdownMs(Number.NaN, 3000), 3000);
  assert.equal(clampCountdownMs(undefined, 3000), 3000);

  const tier = resolveTier('write_file', policy({ countdownMs: 5 }));
  assert.equal(tier.delayMs, 1000);
});

test('approvalPolicyFromSettings reads the countdown fields off BridgeSettings', () => {
  const resolved = approvalPolicyFromSettings({
    ...DEFAULT_BRIDGE_SETTINGS,
    approvalMode: 'countdown',
  });
  assert.equal(resolved.mode, 'countdown');
  assert.equal(resolved.countdownMs, 3000);
  assert.equal(resolved.highRiskCountdownMs, 10000);
  assert.equal(resolved.readOnlyInstant, true);
  assert.equal(resolved.confirmHighRisk, true);
});

test('the clock advances, fires, and floors backwards skew', () => {
  assert.deepEqual(advanceCountdown(3000, 200, false), { action: 'tick', remainingMs: 2800 });
  assert.deepEqual(advanceCountdown(200, 200, false), { action: 'fire', remainingMs: 0 });
  assert.deepEqual(advanceCountdown(50, 5000, false), { action: 'fire', remainingMs: 0 });
  // A system clock stepping backwards must not consume the window.
  assert.deepEqual(advanceCountdown(3000, -9000, false), { action: 'tick', remainingMs: 3000 });
});

test('a hidden tab holds the clock instead of draining it', () => {
  // A throttled background tick can report a full minute of elapsed time; the
  // undo window has to survive it untouched.
  assert.deepEqual(advanceCountdown(3000, 60000, true), { action: 'hold', remainingMs: 3000 });
  assert.deepEqual(advanceCountdown(3000, 200, true), { action: 'hold', remainingMs: 3000 });

  // Returning to the tab resumes from exactly where it paused.
  const held = advanceCountdown(3000, 60000, true);
  assert.deepEqual(advanceCountdown(held.remainingMs, 200, false), {
    action: 'tick',
    remainingMs: 2800,
  });
});

test('banner helpers summarise the pending batch', () => {
  assert.equal(describeCountdownBatch([call('write_file')]), 'write_file');
  assert.equal(
    describeCountdownBatch([call('write_file', 'a'), call('write_file', 'b')]),
    '2 × write_file',
  );
  assert.equal(describeCountdownBatch([call('write_file'), call('edit_file')]), '2 tool calls');
  assert.deepEqual(
    highRiskNames([call('write_file'), call('exec_command'), call('delete_file')]),
    ['exec_command', 'delete_file'],
  );
  assert.deepEqual(highRiskNames([call('read_file')]), []);
});
