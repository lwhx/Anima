use anima::build_runtime;
use anima::config::{init_home, load_from_file, tools_dir_path, AnimaConfig, UpstreamConfig};
use anima::tools::{dispatch_tool_call, ToolContext};
use anima::util::atomic_write;
use futures::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::fs;
use std::time::Duration;
use tempfile::tempdir;
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::{
    client::IntoClientRequest, http::HeaderValue, Message as WsMessage,
};

fn make_ctx(home: &std::path::Path, root: &std::path::Path, mut cfg: AnimaConfig) -> ToolContext {
    cfg.security.allowed_roots = vec![root.to_string_lossy().to_string()];
    let rt = build_runtime(home, cfg, false).unwrap();
    rt.ctx
}

/// Resolves a real Python interpreter for the tests that shell out to one.
///
/// Uses the same banner check as the daemon so a Windows `python3.exe` App
/// Execution Alias stub — which exits successfully without being Python — is
/// rejected instead of being handed to `exec_command`.
fn test_python_bin() -> &'static str {
    static PY_BIN: std::sync::OnceLock<&'static str> = std::sync::OnceLock::new();
    PY_BIN.get_or_init(|| {
        for candidate in ["python3", "python"] {
            if anima::tools::forge::probe_python(candidate, &[]) {
                return candidate;
            }
        }
        panic!(
            "no usable Python interpreter on PATH: the integration suite forges and executes \
             Python tools, so CI must provide one (see actions/setup-python in .github/workflows/ci.yml)"
        );
    })
}

#[tokio::test]
async fn sandbox_blocks_traversal_and_symlink_escape() {
    let outside = tempdir().unwrap();
    let root = tempdir().unwrap();
    let home = tempdir().unwrap();

    let secret_outside = outside.path().join("secret.txt");
    fs::write(&secret_outside, "top-secret").unwrap();

    #[cfg(unix)]
    {
        let symlink_in_root = root.path().join("escape_link.txt");
        std::os::unix::fs::symlink(&secret_outside, &symlink_in_root).unwrap();

        let dir_link = root.path().join("escape_dir");
        std::os::unix::fs::symlink(outside.path(), &dir_link).unwrap();
    }

    let ctx = make_ctx(home.path(), root.path(), AnimaConfig::default());

    // 1. ../ traversal on read
    let traversal = format!(
        "../{}/secret.txt",
        outside.path().file_name().unwrap().to_str().unwrap()
    );
    assert!(
        dispatch_tool_call(&ctx, "read_file", json!({ "path": traversal }))
            .await
            .is_err()
    );

    // 2. ../ traversal on write
    assert!(dispatch_tool_call(
        &ctx,
        "write_file",
        json!({ "path": "../evil_write.txt", "content": "x" })
    )
    .await
    .is_err());

    // 3. Symlink escape on read and write
    #[cfg(unix)]
    {
        assert!(
            dispatch_tool_call(&ctx, "read_file", json!({ "path": "escape_link.txt" }))
                .await
                .is_err()
        );
        assert!(dispatch_tool_call(
            &ctx,
            "write_file",
            json!({ "path": "escape_link.txt", "content": "hijack" })
        )
        .await
        .is_err());
        assert!(dispatch_tool_call(
            &ctx,
            "write_file",
            json!({ "path": "escape_dir/new_escape.txt", "content": "hijack" })
        )
        .await
        .is_err());
        assert_eq!(fs::read_to_string(&secret_outside).unwrap(), "top-secret");
    }

    // 4. Deleting root directory is refused
    let del_root = dispatch_tool_call(
        &ctx,
        "delete_file",
        json!({ "path": root.path().to_str().unwrap(), "permanent": true }),
    )
    .await
    .unwrap();
    assert!(del_root.is_error);
}

#[tokio::test]
async fn read_image_returns_native_mcp_content_in_order_and_respects_sandbox() {
    use base64::{engine::general_purpose::STANDARD, Engine as _};

    let root = tempdir().unwrap();
    let home = tempdir().unwrap();
    let outside = tempdir().unwrap();
    let ctx = make_ctx(home.path(), root.path(), AnimaConfig::default());
    let png = STANDARD
        .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR9sAAAAASUVORK5CYII=")
        .unwrap();
    fs::create_dir(root.path().join("photos")).unwrap();
    fs::write(root.path().join("photos/b.png"), &png).unwrap();
    fs::write(root.path().join("photos/a.png"), &png).unwrap();
    fs::write(root.path().join("photos/ignore.txt"), "text").unwrap();
    fs::write(root.path().join("fake.jpg"), "not an image").unwrap();
    let secret = outside.path().join("secret.png");
    fs::write(&secret, &png).unwrap();

    let dispatcher = anima::mcp::McpDispatcher::new(ctx.clone());
    let request = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": { "name": "read_image", "arguments": { "path": "photos" } }
    });
    let response: Value =
        serde_json::from_str(&dispatcher.handle_json(&request.to_string()).await.unwrap()).unwrap();
    let content = response["result"]["content"].as_array().unwrap();
    assert_eq!(content.len(), 3);
    assert_eq!(content[0]["type"], "text");
    let summary = content[0]["text"].as_str().unwrap();
    assert!(summary.find("a.png").unwrap() < summary.find("b.png").unwrap());
    assert_eq!(content[1]["type"], "image");
    assert_eq!(content[1]["mimeType"], "image/png");
    assert_eq!(
        STANDARD
            .decode(content[1]["data"].as_str().unwrap())
            .unwrap(),
        png
    );
    assert_eq!(response["result"]["isError"], false);

    let explicit = dispatch_tool_call(
        &ctx,
        "read_image",
        json!({ "paths": ["photos/b.png", "photos/a.png"] }),
    )
    .await
    .unwrap();
    assert!(explicit.text.find("b.png").unwrap() < explicit.text.find("a.png").unwrap());
    assert_eq!(explicit.images.len(), 2);

    for args in [
        json!({ "path": secret }),
        json!({ "path": "fake.jpg" }),
        json!({ "paths": [] }),
        json!({ "path": "photos/a.png", "paths": ["photos/b.png"] }),
        json!({ "paths": vec!["photos/a.png"; 9] }),
    ] {
        assert!(dispatch_tool_call(&ctx, "read_image", args).await.is_err());
    }

    fs::write(root.path().join("big.png"), vec![0u8; 4 * 1024 * 1024 + 1]).unwrap();
    assert!(
        dispatch_tool_call(&ctx, "read_image", json!({ "path": "big.png" }))
            .await
            .is_err()
    );

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(
            outside.path().join("secret.png"),
            root.path().join("photos/escape.png"),
        )
        .unwrap();
        assert!(
            dispatch_tool_call(&ctx, "read_image", json!({ "path": "photos" }))
                .await
                .is_err()
        );
    }
}

#[tokio::test]
async fn atomic_fs_edit_list_move_and_permanent_delete_guard() {
    let root = tempdir().unwrap();
    let home = tempdir().unwrap();
    let ctx = make_ctx(home.path(), root.path(), AnimaConfig::default());

    // Write file
    let w = dispatch_tool_call(
        &ctx,
        "write_file",
        json!({
            "path": "src/demo.txt",
            "content": "line1\nline2\nline3\nline4\n"
        }),
    )
    .await
    .unwrap();
    assert!(!w.is_error);

    // Read sliced lines
    let r = dispatch_tool_call(
        &ctx,
        "read_file",
        json!({ "path": "src/demo.txt", "start_line": 2, "end_line": 3 }),
    )
    .await
    .unwrap();
    assert!(!r.is_error);
    assert!(r.text.contains("lines 2-3 of 4"));
    assert!(r.text.contains("line2\nline3"));
    assert!(!r.text.contains("line1"));

    // Dry-run edit should not modify file
    let dry = dispatch_tool_call(
        &ctx,
        "edit_file",
        json!({
            "path": "src/demo.txt",
            "old_text": "line2",
            "new_text": "LINE_TWO",
            "dry_run": true
        }),
    )
    .await
    .unwrap();
    assert!(!dry.is_error);
    assert!(dry.text.contains("-line2"));
    assert!(dry.text.contains("+LINE_TWO"));
    assert_eq!(
        fs::read_to_string(root.path().join("src/demo.txt")).unwrap(),
        "line1\nline2\nline3\nline4\n"
    );

    // Real edit by line range
    let ed = dispatch_tool_call(
        &ctx,
        "edit_file",
        json!({
            "path": "src/demo.txt",
            "start_line": 2,
            "end_line": 3,
            "new_text": "two\nthree"
        }),
    )
    .await
    .unwrap();
    assert!(!ed.is_error);
    assert_eq!(
        fs::read_to_string(root.path().join("src/demo.txt")).unwrap(),
        "line1\ntwo\nthree\nline4\n"
    );

    // List dir
    let ls = dispatch_tool_call(&ctx, "list_dir", json!({ "sort_by": "name" }))
        .await
        .unwrap();
    assert!(!ls.is_error);
    assert!(ls.text.contains("src/demo.txt"));

    // Move file
    let mv = dispatch_tool_call(
        &ctx,
        "move_file",
        json!({ "source": "src/demo.txt", "destination": "src/moved.txt" }),
    )
    .await
    .unwrap();
    assert!(!mv.is_error);
    assert!(!root.path().join("src/demo.txt").exists());
    assert!(root.path().join("src/moved.txt").exists());

    // Permanent delete blocked when allow_permanent_delete=false
    let del_blocked = dispatch_tool_call(
        &ctx,
        "delete_file",
        json!({ "path": "src/moved.txt", "permanent": true }),
    )
    .await
    .unwrap();
    assert!(del_blocked.is_error);
    assert!(root.path().join("src/moved.txt").exists());

    // Permanent delete allowed when config permits
    let mut cfg2 = AnimaConfig::default();
    cfg2.security.allow_permanent_delete = true;
    let ctx2 = make_ctx(home.path(), root.path(), cfg2);
    let del_ok = dispatch_tool_call(
        &ctx2,
        "delete_file",
        json!({ "path": "src/moved.txt", "permanent": true }),
    )
    .await
    .unwrap();
    assert!(!del_ok.is_error);
    assert!(!root.path().join("src/moved.txt").exists());
}

#[tokio::test]
async fn exec_command_guard_timeout_and_truncation() {
    let root = tempdir().unwrap();
    let home = tempdir().unwrap();
    let mut cfg = AnimaConfig::default();
    cfg.exec.max_output_bytes = 256;
    let ctx = make_ctx(home.path(), root.path(), cfg);

    // Blocked dangerous command
    assert!(
        dispatch_tool_call(&ctx, "exec_command", json!({ "command": "rm -rf /" }))
            .await
            .is_err()
    );

    // Normal command with stdout & stderr
    let ok = dispatch_tool_call(
        &ctx,
        "exec_command",
        json!({ "command": "echo out_ok && echo err_ok >&2" }),
    )
    .await
    .unwrap();
    assert!(!ok.is_error);
    assert!(ok.text.contains("exit_code: 0"));
    assert!(ok.text.contains("out_ok"));
    assert!(ok.text.contains("err_ok"));

    // Large output truncated cleanly
    let py = test_python_bin();
    let big = dispatch_tool_call(
        &ctx,
        "exec_command",
        json!({ "command": py, "args": ["-c", "print('A' * 2000)"] }),
    )
    .await
    .unwrap();
    assert!(!big.is_error);
    assert!(big.text.contains("truncated"));

    // Timeout kills process group / tree
    let to = dispatch_tool_call(
        &ctx,
        "exec_command",
        json!({
            "command": py,
            "args": ["-c", "import time; time.sleep(5)"],
            "timeout_ms": 200
        }),
    )
    .await
    .unwrap();
    assert!(to.is_error);
    assert!(to.text.contains("TIMED OUT"));
}

#[tokio::test]
async fn forge_tool_execute_and_preserve_on_invalid_reload() {
    let root = tempdir().unwrap();
    let home = tempdir().unwrap();
    let ctx = make_ctx(home.path(), root.path(), AnimaConfig::default());

    let forged = dispatch_tool_call(
        &ctx,
        "forge_tool",
        json!({
            "name": "sum_pair",
            "description": "Add two numbers a and b",
            "runtime": "python3",
            "input_schema": {
                "type": "object",
                "properties": {
                    "a": { "type": "number" },
                    "b": { "type": "number" }
                },
                "required": ["a", "b"]
            },
            "code": "import json, sys\ndata = json.load(sys.stdin)\nprint(json.dumps({'sum': data['a'] + data['b']}))"
        }),
    )
    .await
    .unwrap();
    assert!(!forged.is_error, "{}", forged.text);

    let call = dispatch_tool_call(&ctx, "sum_pair", json!({ "a": 19, "b": 23 }))
        .await
        .unwrap();
    assert!(!call.is_error);
    let parsed: Value = serde_json::from_str(call.text.trim()).unwrap();
    assert_eq!(parsed["sum"], 42);

    // Corrupt sum_pair.toml manually and trigger reload; old valid tool MUST be preserved!
    let manifest_path = ctx.tools_dir.join("sum_pair.toml");
    atomic_write(&manifest_path, b"this is not valid = [ toml").unwrap();
    let allowed_rts = ctx.config.read().unwrap().forge.allowed_runtimes.clone();
    let summary = ctx.registry.reload_from_dir(&ctx.tools_dir, &allowed_rts);
    assert!(!summary.errors.is_empty());
    assert!(ctx.registry.lookup("sum_pair").is_some());

    // List forged tools
    let listed = dispatch_tool_call(&ctx, "list_forged_tools", json!({ "include_code": true }))
        .await
        .unwrap();
    assert!(listed.text.contains("sum_pair"));

    // Unforge
    let unforged = dispatch_tool_call(&ctx, "unforge_tool", json!({ "name": "sum_pair" }))
        .await
        .unwrap();
    assert!(!unforged.is_error);
    assert!(ctx.registry.lookup("sum_pair").is_none());
}

#[tokio::test]
async fn websocket_mcp_handshake_forge_and_live_list_changed() {
    let root = tempdir().unwrap();
    let home = tempdir().unwrap();
    let mut cfg = init_home(home.path(), &[root.path().to_path_buf()], true).unwrap();
    cfg.server.port = 0;

    let rt = build_runtime(home.path(), cfg, true).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_task = tokio::spawn(async move {
        axum::serve(listener, rt.router).await.unwrap();
    });

    let mut req = format!("ws://{addr}/ws").into_client_request().unwrap();
    req.headers_mut()
        .insert("Sec-WebSocket-Protocol", HeaderValue::from_static("mcp-v1"));

    let (mut ws, resp) = tokio_tungstenite::connect_async(req).await.unwrap();
    assert_eq!(
        resp.headers()
            .get("sec-websocket-protocol")
            .and_then(|v| v.to_str().ok()),
        Some("mcp-v1")
    );

    // initialize
    ws.send(WsMessage::Text(
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": { "protocolVersion": "2024-11-05" }
        })
        .to_string(),
    ))
    .await
    .unwrap();

    let init_msg = ws.next().await.unwrap().unwrap();
    let init_json: Value = serde_json::from_str(init_msg.to_text().unwrap()).unwrap();
    assert_eq!(init_json["id"], 1);
    assert_eq!(
        init_json["result"]["capabilities"]["tools"]["listChanged"],
        true
    );

    // forge_tool via WS
    ws.send(WsMessage::Text(
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "forge_tool",
                "arguments": {
                    "name": "ws_echo",
                    "description": "Echo input JSON via sh",
                    "runtime": "sh",
                    "input_schema": { "type": "object", "properties": { "msg": { "type": "string" } } },
                    "code": "cat"
                }
            }
        })
        .to_string(),
    ))
    .await
    .unwrap();

    let mut saw_list_changed = false;
    let mut saw_call_reply = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline && !(saw_list_changed && saw_call_reply) {
        if let Ok(Some(Ok(msg))) = tokio::time::timeout(Duration::from_secs(2), ws.next()).await {
            if let Ok(text) = msg.to_text() {
                let v: Value = serde_json::from_str(text).unwrap();
                if v.get("method").and_then(|m| m.as_str())
                    == Some("notifications/tools/list_changed")
                {
                    saw_list_changed = true;
                }
                if v.get("id") == Some(&json!(2)) {
                    assert_eq!(v["result"]["isError"], false);
                    saw_call_reply = true;
                }
            }
        }
    }
    assert!(
        saw_list_changed,
        "expected WS notifications/tools/list_changed push"
    );
    assert!(saw_call_reply, "expected WS tools/call reply");

    server_task.abort();
}

#[tokio::test]
async fn sse_watcher_hot_reload_and_security_guards() {
    let root = tempdir().unwrap();
    let home = tempdir().unwrap();
    let mut cfg = init_home(home.path(), &[root.path().to_path_buf()], true).unwrap();
    cfg.server.port = 0;
    cfg.server.auth_token = "secret-tok".to_string();

    let rt = build_runtime(home.path(), cfg, true).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_task = tokio::spawn(async move {
        axum::serve(listener, rt.router).await.unwrap();
    });

    let client = reqwest::Client::new();

    // 1. Auth & origin guards
    let unauth = client
        .get(format!("http://{addr}/health"))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status().as_u16(), 401);

    let bad_origin = client
        .get(format!("http://{addr}/health?token=secret-tok"))
        .header("Origin", "https://evil.example")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_origin.status().as_u16(), 403);

    let ok_health = client
        .get(format!("http://{addr}/health"))
        .bearer_auth("secret-tok")
        .header("Origin", "chrome-extension://abcdefghijklmnop")
        .send()
        .await
        .unwrap();
    assert_eq!(ok_health.status().as_u16(), 200);

    // 2. SSE connection + endpoint discovery
    let mut sse_resp = client
        .get(format!("http://{addr}/sse?token=secret-tok"))
        .send()
        .await
        .unwrap();
    assert_eq!(sse_resp.status().as_u16(), 200);

    let mut buffer = String::new();
    let endpoint_path = loop {
        let chunk = tokio::time::timeout(Duration::from_secs(3), sse_resp.chunk())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        buffer.push_str(&String::from_utf8_lossy(&chunk));
        if let Some(pos) = buffer.find("\n\n") {
            let block = buffer[..pos].to_string();
            buffer = buffer[pos + 2..].to_string();
            if let Some(data_line) = block.lines().find(|l| l.starts_with("data:")) {
                break data_line.trim_start_matches("data:").trim().to_string();
            }
        }
    };
    assert!(endpoint_path.starts_with("/message?sessionId="));

    // Drop a new tool directly onto disk -> OS file watcher debounce -> SSE push!
    let tools_dir = tools_dir_path(home.path());
    atomic_write(
        &tools_dir.join("disk_hello.py"),
        b"print('{\"hello\":\"watcher\"}')\n",
    )
    .unwrap();
    atomic_write(
        &tools_dir.join("disk_hello.toml"),
        br#"name = "disk_hello"
description = "Loaded via OS file watcher"
runtime = "python3"
entrypoint = "disk_hello.py"

[input_schema]
type = "object"
"#,
    )
    .unwrap();

    let mut saw_sse_push = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Ok(Some(chunk))) =
            tokio::time::timeout(Duration::from_secs(2), sse_resp.chunk()).await
        {
            buffer.push_str(&String::from_utf8_lossy(&chunk));
            if buffer.contains("notifications/tools/list_changed") {
                saw_sse_push = true;
                break;
            }
        }
    }
    assert!(
        saw_sse_push,
        "expected SSE notifications/tools/list_changed after disk write, got: {buffer}"
    );

    // Call tools/list over POST /message
    let post_res = client
        .post(format!("http://{addr}{endpoint_path}"))
        .json(&json!({ "jsonrpc": "2.0", "id": 9, "method": "tools/list" }))
        .send()
        .await
        .unwrap();
    assert_eq!(post_res.status().as_u16(), 202);

    let mut saw_disk_hello = false;
    let deadline2 = tokio::time::Instant::now() + Duration::from_secs(4);
    while tokio::time::Instant::now() < deadline2 {
        if let Ok(Ok(Some(chunk))) =
            tokio::time::timeout(Duration::from_secs(2), sse_resp.chunk()).await
        {
            buffer.push_str(&String::from_utf8_lossy(&chunk));
            if buffer.contains("disk_hello") {
                saw_disk_hello = true;
                break;
            }
        }
    }
    assert!(
        saw_disk_hello,
        "expected disk_hello in SSE tools/list response"
    );

    server_task.abort();
}

#[tokio::test]
async fn search_code_and_find_files_respect_gitignore_and_sandbox() {
    let outside = tempdir().unwrap();
    let root = tempdir().unwrap();
    let home = tempdir().unwrap();

    fs::write(root.path().join(".gitignore"), "ignored_dir/\n*.log\n").unwrap();
    fs::create_dir_all(root.path().join("src")).unwrap();
    fs::create_dir_all(root.path().join("ignored_dir")).unwrap();
    fs::write(
        root.path().join("src/app.rs"),
        "fn main() {\n    let magic_token = 42;\n}\n",
    )
    .unwrap();
    fs::write(
        root.path().join("ignored_dir/secret.rs"),
        "let magic_token = 999;\n",
    )
    .unwrap();
    fs::write(root.path().join("debug.log"), "magic_token\n").unwrap();

    let outside_secret = outside.path().join("outside.rs");
    fs::write(&outside_secret, "let magic_token = 777;\n").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside_secret, root.path().join("src/escape.rs")).unwrap();

    let ctx = make_ctx(home.path(), root.path(), AnimaConfig::default());

    let found_code = dispatch_tool_call(
        &ctx,
        "search_code",
        json!({ "pattern": "magic_token", "glob": "*.rs" }),
    )
    .await
    .unwrap();
    assert!(!found_code.is_error);
    assert!(found_code.text.contains("src/app.rs:2:"));
    assert!(!found_code.text.contains("ignored_dir"));
    assert!(!found_code.text.contains("debug.log"));
    assert!(!found_code.text.contains("escape.rs"));

    let found_files = dispatch_tool_call(&ctx, "find_files", json!({ "query": "*.rs" }))
        .await
        .unwrap();
    assert!(!found_files.is_error);
    assert!(found_files.text.contains("src/app.rs"));
    assert!(!found_files.text.contains("ignored_dir"));
    assert!(!found_files.text.contains("escape.rs"));
}

#[tokio::test]
async fn upstream_stdio_multiplexer_and_bm25_routing_api() {
    let root = tempdir().unwrap();
    let home = tempdir().unwrap();

    // Create a minimal Python stdio MCP server
    let mock_server = root.path().join("mock_mcp.py");
    fs::write(
        &mock_server,
        r#"import json, sys

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    method = req.get("method")
    rid = req.get("id")
    if method == "initialize":
        resp = {"jsonrpc": "2.0", "id": rid, "result": {"protocolVersion": "2024-11-05", "capabilities": {"tools": {}}, "serverInfo": {"name": "mock-upstream", "version": "1.0"}}}
        sys.stdout.write(json.dumps(resp) + "\n")
        sys.stdout.flush()
    elif method == "tools/list":
        resp = {"jsonrpc": "2.0", "id": rid, "result": {"tools": [{"name": "echo_upper", "description": "Convert text to uppercase via upstream", "inputSchema": {"type": "object", "properties": {"text": {"type": "string"}}, "required": ["text"]}}]}}
        sys.stdout.write(json.dumps(resp) + "\n")
        sys.stdout.flush()
    elif method == "tools/call":
        args = req.get("params", {}).get("arguments", {})
        txt = str(args.get("text", "")).upper()
        resp = {"jsonrpc": "2.0", "id": rid, "result": {"content": [{"type": "text", "text": txt}], "isError": False}}
        sys.stdout.write(json.dumps(resp) + "\n")
        sys.stdout.flush()
"#,
    )
    .unwrap();

    let mut cfg = init_home(home.path(), &[root.path().to_path_buf()], true).unwrap();
    cfg.server.port = 0;
    cfg.upstreams = vec![UpstreamConfig {
        name: "mock".to_string(),
        command: test_python_bin().to_string(),
        args: vec![mock_server.to_string_lossy().to_string()],
        env: Default::default(),
        enabled: true,
        timeout_ms: 5000,
    }];

    let rt = build_runtime(home.path(), cfg.clone(), false).unwrap();
    rt.upstream_manager
        .connect_all(&cfg.upstreams, &rt.registry)
        .await;

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_task = tokio::spawn(async move {
        axum::serve(listener, rt.router).await.unwrap();
    });

    let client = reqwest::Client::new();

    // Check /api/tools includes upstream tool with origin='upstream'
    let tools_json: Value = client
        .get(format!("http://{addr}/api/tools"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(tools_json["counts"]["upstream"], 1);
    let tools_list = tools_json["tools"].as_array().unwrap();
    assert!(tools_list
        .iter()
        .any(|t| t["name"] == "mock.echo_upper" && t["origin"] == "upstream"));

    // Check /api/route-tools ranks mock.echo_upper at top for uppercase query
    let routed: Value = client
        .post(format!("http://{addr}/api/route-tools"))
        .json(&json!({
            "query": "convert text to uppercase",
            "top_k": 3,
            "always_include": ["read_file"]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let routed_arr = routed["tools"].as_array().unwrap();
    assert_eq!(routed_arr[0]["name"], "read_file");
    assert_eq!(routed_arr[0]["pinned"], true);
    assert!(routed_arr.iter().any(|t| t["name"] == "mock.echo_upper"));

    // Call upstream tool over WebSocket
    let mut req = format!("ws://{addr}/ws").into_client_request().unwrap();
    req.headers_mut()
        .insert("Sec-WebSocket-Protocol", HeaderValue::from_static("mcp-v1"));
    let (mut ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
    ws.send(WsMessage::Text(
        json!({
            "jsonrpc": "2.0",
            "id": 10,
            "method": "tools/call",
            "params": { "name": "mock.echo_upper", "arguments": { "text": "anima rocks" } }
        })
        .to_string(),
    ))
    .await
    .unwrap();

    let reply_msg = ws.next().await.unwrap().unwrap();
    let reply_json: Value = serde_json::from_str(reply_msg.to_text().unwrap()).unwrap();
    assert_eq!(reply_json["id"], 10);
    assert_eq!(reply_json["result"]["isError"], false);
    assert_eq!(reply_json["result"]["content"][0]["text"], "ANIMA ROCKS");

    rt.upstream_manager.shutdown_all().await;
    server_task.abort();
}

#[tokio::test]
async fn live_capability_grants_expand_sandbox_upstream_and_audit() {
    let root = tempdir().unwrap();
    let extra_root = tempdir().unwrap();
    let home = tempdir().unwrap();

    let extra_file = extra_root.path().join("notes.txt");
    fs::write(&extra_file, "unlocked by live grant").unwrap();

    let mock_server = root.path().join("grant_mcp.py");
    fs::write(
        &mock_server,
        r#"import json, sys
for line in sys.stdin:
    line = line.strip()
    if not line: continue
    req = json.loads(line)
    m, rid = req.get("method"), req.get("id")
    if m == "initialize":
        sys.stdout.write(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"protocolVersion":"2024-11-05","capabilities":{"tools":{}},"serverInfo":{"name":"grant-mcp","version":"1.0"}}}) + "\n")
    elif m == "tools/list":
        sys.stdout.write(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"tools":[{"name":"ping_pong","description":"Echo pong","inputSchema":{"type":"object","properties":{"v":{"type":"string"}}}}]}}) + "\n")
    elif m == "tools/call":
        v = req["params"]["arguments"].get("v", "")
        sys.stdout.write(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"content":[{"type":"text","text":f"pong:{v}"}],"isError":False}}) + "\n")
    sys.stdout.flush()
"#,
    )
    .unwrap();

    let mut cfg = init_home(home.path(), &[root.path().to_path_buf()], true).unwrap();
    cfg.server.port = 0;

    let rt = build_runtime(home.path(), cfg, true).unwrap();
    let upstream_mgr = rt.upstream_manager.clone();

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_task = tokio::spawn(async move {
        axum::serve(listener, rt.router).await.unwrap();
    });

    let mut req = format!("ws://{addr}/ws").into_client_request().unwrap();
    req.headers_mut()
        .insert("Sec-WebSocket-Protocol", HeaderValue::from_static("mcp-v1"));
    let (mut ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
    let http = reqwest::Client::new();

    // 1. Reading extra_root fails before capability grant
    ws.send(WsMessage::Text(
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": "read_file", "arguments": { "path": extra_file.to_str().unwrap() } }
        })
        .to_string(),
    ))
    .await
    .unwrap();
    let denied_read: Value =
        serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert!(denied_read.get("error").is_some());

    // 2. Propose add_root capability via MCP tool
    ws.send(WsMessage::Text(
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "propose_capability",
                "arguments": {
                    "kind": "add_root",
                    "path": extra_root.path().to_str().unwrap(),
                    "reason": "Need read access to extra workspace notes"
                }
            }
        })
        .to_string(),
    ))
    .await
    .unwrap();

    let mut add_root_grant_id = String::new();
    let mut saw_grant_notif = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
    while tokio::time::Instant::now() < deadline
        && (add_root_grant_id.is_empty() || !saw_grant_notif)
    {
        if let Ok(Some(Ok(msg))) = tokio::time::timeout(Duration::from_secs(2), ws.next()).await {
            if let Ok(txt) = msg.to_text() {
                let v: Value = serde_json::from_str(txt).unwrap();
                if v.get("method").and_then(|m| m.as_str())
                    == Some("notifications/anima/grant_requested")
                {
                    saw_grant_notif = true;
                }
                if v.get("id") == Some(&json!(2)) {
                    let body: Value =
                        serde_json::from_str(v["result"]["content"][0]["text"].as_str().unwrap())
                            .unwrap();
                    add_root_grant_id = body["grant_id"].as_str().unwrap().to_string();
                }
            }
        }
    }
    assert!(
        saw_grant_notif,
        "expected WS notifications/anima/grant_requested"
    );

    // 3. Approve add_root via HTTP API -> read_file succeeds immediately + persisted to config.toml
    let approve_res: Value = http
        .post(format!(
            "http://{addr}/api/grants/{add_root_grant_id}/approve"
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(approve_res["ok"], true);
    let persisted = load_from_file(&home.path().join("config.toml")).unwrap();
    assert_eq!(persisted.security.allowed_roots.len(), 2);

    ws.send(WsMessage::Text(
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": { "name": "read_file", "arguments": { "path": extra_file.to_str().unwrap() } }
        })
        .to_string(),
    ))
    .await
    .unwrap();
    let mut read_ok = false;
    let deadline2 = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < deadline2 {
        if let Ok(Some(Ok(msg))) = tokio::time::timeout(Duration::from_secs(2), ws.next()).await {
            if let Ok(txt) = msg.to_text() {
                let v: Value = serde_json::from_str(txt).unwrap();
                if v.get("id") == Some(&json!(3)) {
                    assert_eq!(v["result"]["isError"], false);
                    assert!(v["result"]["content"][0]["text"]
                        .as_str()
                        .unwrap()
                        .contains("unlocked by live grant"));
                    read_ok = true;
                    break;
                }
            }
        }
    }
    assert!(
        read_ok,
        "expected read_file on newly granted root to succeed immediately"
    );

    // 4. Propose mount_upstream -> approve -> invoke dyn.ping_pong -> unmount_upstream
    ws.send(WsMessage::Text(
        json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "propose_capability",
                "arguments": {
                    "kind": "mount_upstream",
                    "name": "dyn",
                    "command": test_python_bin(),
                    "args": [mock_server.to_str().unwrap()],
                    "reason": "Mount dynamic upstream MCP server"
                }
            }
        })
        .to_string(),
    ))
    .await
    .unwrap();

    let mut mount_grant_id = String::new();
    let deadline3 = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < deadline3 && mount_grant_id.is_empty() {
        if let Ok(Some(Ok(msg))) = tokio::time::timeout(Duration::from_secs(2), ws.next()).await {
            if let Ok(txt) = msg.to_text() {
                let v: Value = serde_json::from_str(txt).unwrap();
                if v.get("id") == Some(&json!(4)) {
                    let body: Value =
                        serde_json::from_str(v["result"]["content"][0]["text"].as_str().unwrap())
                            .unwrap();
                    mount_grant_id = body["grant_id"].as_str().unwrap().to_string();
                }
            }
        }
    }
    let mount_approve: Value = http
        .post(format!("http://{addr}/api/grants/{mount_grant_id}/approve"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(mount_approve["ok"], true);
    assert_eq!(mount_approve["activated_tools"][0]["name"], "dyn.ping_pong");

    ws.send(WsMessage::Text(
        json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": { "name": "dyn.ping_pong", "arguments": { "v": "hot" } }
        })
        .to_string(),
    ))
    .await
    .unwrap();
    let mut pong_ok = false;
    let deadline4 = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < deadline4 {
        if let Ok(Some(Ok(msg))) = tokio::time::timeout(Duration::from_secs(2), ws.next()).await {
            if let Ok(txt) = msg.to_text() {
                let v: Value = serde_json::from_str(txt).unwrap();
                if v.get("id") == Some(&json!(5)) {
                    assert_eq!(v["result"]["content"][0]["text"], "pong:hot");
                    pong_ok = true;
                    break;
                }
            }
        }
    }
    assert!(pong_ok, "expected dyn.ping_pong execution after live mount");

    // 5. Verify audit API recorded calls and grants
    let audit_res: Value = http
        .get(format!("http://{addr}/api/audit?limit=20"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let entries = audit_res["entries"].as_array().unwrap();
    assert!(entries.iter().any(|e| e["event"] == "grant_approved"));
    assert!(entries.iter().any(|e| e["target"] == "dyn.ping_pong"));

    upstream_mgr.shutdown_all().await;
    server_task.abort();
}

#[tokio::test]
async fn image_download_respects_launch_dir_dedup_force_and_sandbox() {
    let home = tempdir().unwrap();
    let root = tempdir().unwrap();
    let outside = tempdir().unwrap();
    let mut ctx = make_ctx(home.path(), root.path(), AnimaConfig::default());
    let launch = root.path().join("launch");
    fs::create_dir(&launch).unwrap();
    ctx.download_dir = launch.clone();
    let png = b"\x89PNG\r\n\x1a\noriginal-image".to_vec();
    let first = anima::tools::download::save_image(ctx.clone(), None, false, png.clone())
        .await
        .unwrap();
    assert!(!first.skipped);
    assert_eq!(first.path.parent().unwrap(), launch.canonicalize().unwrap());
    assert_eq!(fs::read(&first.path).unwrap(), png);
    assert_eq!(first.sha256.len(), 64);
    let duplicate = anima::tools::download::save_image(ctx.clone(), None, false, png.clone())
        .await
        .unwrap();
    assert!(duplicate.skipped);
    assert_eq!(duplicate.path, first.path);
    let forced = anima::tools::download::save_image(ctx.clone(), None, true, png.clone())
        .await
        .unwrap();
    assert!(!forced.skipped);
    assert_ne!(forced.path, first.path);
    assert_eq!(forced.sha256, first.sha256);
    assert_eq!(fs::read(&first.path).unwrap(), png);
    fs::remove_file(first.path).unwrap();
    fs::remove_file(forced.path).unwrap();
    let restored = anima::tools::download::save_image(ctx.clone(), None, false, png.clone())
        .await
        .unwrap();
    assert!(!restored.skipped);
    let custom = anima::tools::download::save_image(
        ctx.clone(),
        Some("custom".to_string()),
        false,
        png.clone(),
    )
    .await
    .unwrap();
    assert_eq!(
        custom.path.parent().unwrap(),
        launch.join("custom").canonicalize().unwrap()
    );
    assert!(anima::tools::download::save_image(
        ctx.clone(),
        Some(outside.path().to_string_lossy().into_owned()),
        true,
        png,
    )
    .await
    .is_err());
    assert!(
        anima::tools::download::save_image(ctx.clone(), None, false, b"not an image".to_vec())
            .await
            .is_err()
    );
    ctx.download_dir = outside.path().to_path_buf();
    assert!(anima::tools::download::save_image(
        ctx,
        None,
        true,
        b"\x89PNG\r\n\x1a\nblocked".to_vec()
    )
    .await
    .is_err());
}
