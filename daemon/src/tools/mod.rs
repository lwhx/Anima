pub mod capability;
pub mod download;
pub mod exec;
pub mod forge;
pub mod fs;
pub mod image;
pub mod search;

use serde_json::Value;
use std::path::PathBuf;
use std::sync::{Arc, RwLock};
use std::time::Instant;

use crate::audit::AuditLogger;
use crate::config::AnimaConfig;
use crate::grants::GrantManager;
use crate::registry::{ToolDefinition, ToolLookup, ToolRegistry};
use crate::sandbox::{CommandGuard, PathSandbox};
use crate::upstream::UpstreamManager;

#[derive(Debug, Clone)]
pub struct ImageContent {
    pub mime_type: String,
    pub data: String,
}

#[derive(Debug, Clone)]
pub struct ToolOutput {
    pub text: String,
    pub is_error: bool,
    pub images: Vec<ImageContent>,
}

impl ToolOutput {
    pub fn ok(text: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            is_error: false,
            images: Vec::new(),
        }
    }

    pub fn err(text: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            is_error: true,
            images: Vec::new(),
        }
    }
}

#[derive(Clone)]
pub struct ToolContext {
    pub home_dir: PathBuf,
    /// The actual launch directory, never the configured allowed_root or Anima home.
    pub download_dir: PathBuf,
    pub config: Arc<RwLock<AnimaConfig>>,
    pub sandbox: Arc<RwLock<PathSandbox>>,
    pub command_guard: Arc<CommandGuard>,
    pub registry: ToolRegistry,
    pub tools_dir: PathBuf,
    pub upstream_manager: Arc<UpstreamManager>,
    pub grants: GrantManager,
    pub audit: AuditLogger,
}

impl ToolContext {
    pub fn resolve_existing(&self, raw: &str) -> anyhow::Result<PathBuf> {
        let guard = self.sandbox.read().unwrap();
        guard.resolve_existing(raw)
    }

    pub fn resolve_for_write(&self, raw: &str) -> anyhow::Result<PathBuf> {
        let guard = self.sandbox.read().unwrap();
        guard.resolve_for_write(raw)
    }

    pub fn primary_root(&self) -> anyhow::Result<PathBuf> {
        let guard = self.sandbox.read().unwrap();
        Ok(guard.primary_root()?.to_path_buf())
    }

    pub fn is_root_dir(&self, canonical: &std::path::Path) -> bool {
        let guard = self.sandbox.read().unwrap();
        guard.is_root_dir(canonical)
    }

    pub fn is_within_roots(&self, canonical: &std::path::Path) -> bool {
        let guard = self.sandbox.read().unwrap();
        guard.roots().iter().any(|r| canonical.starts_with(r))
    }

    pub fn config_snapshot(&self) -> AnimaConfig {
        self.config.read().unwrap().clone()
    }
}

pub fn builtin_definitions() -> Vec<ToolDefinition> {
    let mut defs = Vec::new();
    defs.extend(fs::definitions());
    defs.extend(image::definitions());
    defs.extend(download::definitions());
    defs.extend(search::definitions());
    defs.extend(exec::definitions());
    defs.extend(forge::definitions());
    defs.extend(capability::definitions());
    defs
}

pub async fn dispatch_tool_call(
    ctx: &ToolContext,
    name: &str,
    arguments: Value,
) -> anyhow::Result<ToolOutput> {
    let started = Instant::now();
    let lookup = ctx
        .registry
        .lookup(name)
        .ok_or_else(|| anyhow::anyhow!("unknown tool: {name}"))?;

    let origin = match &lookup {
        ToolLookup::Builtin(_) => "builtin",
        ToolLookup::Dynamic(_) => "forged",
        ToolLookup::Upstream(_) => "upstream",
    }
    .to_string();

    let res = match lookup {
        ToolLookup::Builtin(_) => match name {
            "read_file" => fs::read_file(ctx, arguments).await,
            "read_image" => image::read_image(ctx, arguments).await,
            "download_image" => Ok(ToolOutput::err(
                "download_image requires Anima Bridge in the current ChatGPT/Gemini tab",
            )),
            "write_file" => fs::write_file(ctx, arguments).await,
            "edit_file" => fs::edit_file(ctx, arguments).await,
            "list_dir" => fs::list_dir(ctx, arguments).await,
            "move_file" => fs::move_file(ctx, arguments).await,
            "delete_file" => fs::delete_file(ctx, arguments).await,
            "search_code" => search::search_code(ctx, arguments).await,
            "find_files" => search::find_files(ctx, arguments).await,
            "exec_command" => exec::exec_command(ctx, arguments).await,
            "forge_tool" => forge::forge_tool(ctx, arguments).await,
            "unforge_tool" => forge::unforge_tool(ctx, arguments).await,
            "list_forged_tools" => forge::list_forged_tools(ctx, arguments).await,
            "propose_capability" => capability::propose_capability(ctx, arguments).await,
            _ => anyhow::bail!("unhandled built-in tool: {name}"),
        },
        ToolLookup::Dynamic(tool) => forge::execute_dynamic_tool(ctx, &tool, arguments).await,
        ToolLookup::Upstream(u) => {
            ctx.upstream_manager
                .call_tool(&u.upstream_name, &u.original_name, arguments)
                .await
        }
    };

    let duration_ms = started.elapsed().as_millis() as u64;
    match &res {
        Ok(out) => ctx.audit.record(
            "tool_call",
            name,
            Some(origin),
            Some(duration_ms),
            Some(out.is_error),
            if out.is_error {
                Some(out.text.chars().take(180).collect())
            } else {
                None
            },
        ),
        Err(err) => ctx.audit.record(
            "tool_call",
            name,
            Some(origin),
            Some(duration_ms),
            Some(true),
            Some(err.to_string().chars().take(180).collect()),
        ),
    }

    res
}
