use anyhow::{bail, Context, Result};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::process::Stdio;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, oneshot, Mutex, RwLock};

use crate::config::UpstreamConfig;
use crate::registry::{ToolDefinition, ToolRegistry, UpstreamTool};
use crate::tools::ToolOutput;

pub struct UpstreamClient {
    name: String,
    timeout: Duration,
    next_id: AtomicU64,
    write_tx: mpsc::Sender<String>,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>,
    child: Mutex<Option<Child>>,
    reader_task: tokio::task::JoinHandle<()>,
    writer_task: tokio::task::JoinHandle<()>,
}

impl UpstreamClient {
    pub async fn spawn_and_init(cfg: &UpstreamConfig, registry: ToolRegistry) -> Result<Arc<Self>> {
        let mut cmd = Command::new(&cfg.command);
        cmd.args(&cfg.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if !cfg.env.is_empty() {
            cmd.envs(&cfg.env);
        }

        let mut child = cmd.spawn().with_context(|| {
            format!(
                "failed to spawn upstream MCP '{}' ({})",
                cfg.name, cfg.command
            )
        })?;

        let stdin = child.stdin.take().context("upstream missing stdin")?;
        let stdout = child.stdout.take().context("upstream missing stdout")?;
        let stderr = child.stderr.take().context("upstream missing stderr")?;

        let upstream_name_err = cfg.name.clone();
        tokio::spawn(async move {
            let mut err_reader = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = err_reader.next_line().await {
                if !line.trim().is_empty() {
                    tracing::debug!("[upstream:{}] stderr: {}", upstream_name_err, line);
                }
            }
        });

        let (write_tx, mut write_rx) = mpsc::channel::<String>(64);
        let writer_task = tokio::spawn(async move {
            let mut stdin = stdin;
            while let Some(line) = write_rx.recv().await {
                if stdin.write_all(line.as_bytes()).await.is_err() {
                    break;
                }
                if stdin.write_all(b"\n").await.is_err() {
                    break;
                }
                let _ = stdin.flush().await;
            }
        });

        let pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let (refresh_tx, mut refresh_rx) = mpsc::unbounded_channel::<()>();

        let pending_reader = pending.clone();
        let upstream_name_read = cfg.name.clone();
        let reader_task = tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                    tracing::debug!(
                        "[upstream:{}] non-JSON stdout: {}",
                        upstream_name_read,
                        trimmed
                    );
                    continue;
                };
                if let Some(id_num) = val.get("id").and_then(|v| v.as_u64()) {
                    if let Some(tx) = pending_reader.lock().await.remove(&id_num) {
                        let _ = tx.send(val);
                    }
                    continue;
                }
                if val.get("method").and_then(|m| m.as_str())
                    == Some("notifications/tools/list_changed")
                {
                    let _ = refresh_tx.send(());
                }
            }
            // Clear pending waiters on EOF
            pending_reader.lock().await.clear();
        });

        let client = Arc::new(Self {
            name: cfg.name.clone(),
            timeout: Duration::from_millis(cfg.timeout_ms.clamp(500, 300_000)),
            next_id: AtomicU64::new(1),
            write_tx,
            pending,
            child: Mutex::new(Some(child)),
            reader_task,
            writer_task,
        });

        // Perform MCP handshake: initialize -> notifications/initialized -> tools/list
        let _init = client
            .request(
                "initialize",
                Some(json!({
                    "protocolVersion": "2024-11-05",
                    "capabilities": {},
                    "clientInfo": {
                        "name": "anima-multiplexer",
                        "version": env!("CARGO_PKG_VERSION")
                    }
                })),
            )
            .await?;

        client.notify("notifications/initialized", None).await?;

        client.sync_tools(&registry).await?;

        // Background task handling notifications/tools/list_changed from upstream
        let weak_client = Arc::downgrade(&client);
        let reg_clone = registry.clone();
        tokio::spawn(async move {
            while refresh_rx.recv().await.is_some() {
                let Some(strong) = weak_client.upgrade() else {
                    break;
                };
                if let Err(err) = strong.sync_tools(&reg_clone).await {
                    tracing::warn!(
                        "[upstream:{}] failed to refresh tools on list_changed: {}",
                        strong.name,
                        err
                    );
                }
            }
        });

        Ok(client)
    }

    pub async fn sync_tools(&self, registry: &ToolRegistry) -> Result<Vec<ToolDefinition>> {
        let resp = self.request("tools/list", None).await?;
        let tools_arr = resp
            .get("tools")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();

        let mut mapped = Vec::with_capacity(tools_arr.len());
        let mut defs = Vec::with_capacity(tools_arr.len());
        for item in tools_arr {
            let Some(orig_name) = item.get("name").and_then(|v| v.as_str()) else {
                continue;
            };
            let description = item
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let input_schema = item
                .get("inputSchema")
                .cloned()
                .unwrap_or_else(|| json!({ "type": "object" }));
            let namespaced = format!("{}.{}", self.name, orig_name);

            let def = ToolDefinition {
                name: namespaced,
                description,
                input_schema,
            };
            defs.push(def.clone());
            mapped.push(UpstreamTool {
                definition: def,
                upstream_name: self.name.clone(),
                original_name: orig_name.to_string(),
            });
        }

        registry.set_upstream_tools(&self.name, mapped);
        Ok(defs)
    }

    pub async fn call_tool(&self, original_name: &str, arguments: Value) -> Result<ToolOutput> {
        let res = self
            .request(
                "tools/call",
                Some(json!({
                    "name": original_name,
                    "arguments": arguments
                })),
            )
            .await?;

        let is_error = res
            .get("isError")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let text = if let Some(arr) = res.get("content").and_then(|v| v.as_array()) {
            let parts: Vec<String> = arr
                .iter()
                .map(|c| {
                    if let Some(t) = c.get("text").and_then(|v| v.as_str()) {
                        t.to_string()
                    } else {
                        c.to_string()
                    }
                })
                .collect();
            parts.join("\n")
        } else {
            serde_json::to_string_pretty(&res)?
        };

        Ok(ToolOutput {
            text,
            is_error,
            images: Vec::new(),
        })
    }

    async fn notify(&self, method: &str, params: Option<Value>) -> Result<()> {
        let mut msg = json!({
            "jsonrpc": "2.0",
            "method": method
        });
        if let Some(p) = params {
            msg["params"] = p;
        }
        self.write_tx
            .send(serde_json::to_string(&msg)?)
            .await
            .map_err(|_| anyhow::anyhow!("upstream '{}' stdin closed", self.name))?;
        Ok(())
    }

    async fn request(&self, method: &str, params: Option<Value>) -> Result<Value> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let mut msg = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method
        });
        if let Some(p) = params {
            msg["params"] = p;
        }

        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);

        if self
            .write_tx
            .send(serde_json::to_string(&msg)?)
            .await
            .is_err()
        {
            self.pending.lock().await.remove(&id);
            bail!("upstream '{}' stdin closed", self.name);
        }

        let response = match tokio::time::timeout(self.timeout, rx).await {
            Ok(Ok(val)) => val,
            Ok(Err(_)) => bail!(
                "upstream '{}' closed connection before replying to {method}",
                self.name
            ),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                bail!(
                    "upstream '{}' timed out after {}ms calling {method}",
                    self.name,
                    self.timeout.as_millis()
                );
            }
        };

        if let Some(err_obj) = response.get("error") {
            let msg = err_obj
                .get("message")
                .and_then(|m| m.as_str())
                .unwrap_or("unknown upstream RPC error");
            bail!("upstream '{}' error: {}", self.name, msg);
        }

        Ok(response.get("result").cloned().unwrap_or(Value::Null))
    }

    pub async fn shutdown(&self) {
        self.reader_task.abort();
        self.writer_task.abort();
        if let Some(mut child) = self.child.lock().await.take() {
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
    }
}

#[derive(Default)]
pub struct UpstreamManager {
    clients: RwLock<HashMap<String, Arc<UpstreamClient>>>,
}

impl UpstreamManager {
    pub fn new() -> Self {
        Self {
            clients: RwLock::new(HashMap::new()),
        }
    }

    pub async fn connect_all(&self, configs: &[UpstreamConfig], registry: &ToolRegistry) {
        for cfg in configs {
            if !cfg.enabled {
                continue;
            }
            if let Err(err) = self.connect_one(cfg, registry).await {
                tracing::warn!("failed to connect upstream MCP '{}': {}", cfg.name, err);
            }
        }
    }

    pub async fn connect_one(
        &self,
        cfg: &UpstreamConfig,
        registry: &ToolRegistry,
    ) -> Result<Vec<ToolDefinition>> {
        if cfg.name.trim().is_empty() || cfg.command.trim().is_empty() {
            bail!("upstream name and command must not be empty");
        }
        // Shut down any existing client with the same name before re-connecting
        if let Some(old) = self.clients.write().await.remove(&cfg.name) {
            old.shutdown().await;
        }
        let client = UpstreamClient::spawn_and_init(cfg, registry.clone()).await?;
        let tools = client.sync_tools(registry).await?;
        tracing::info!(
            "connected upstream MCP '{}' ({}) with {} tools",
            cfg.name,
            cfg.command,
            tools.len()
        );
        self.clients.write().await.insert(cfg.name.clone(), client);
        Ok(tools)
    }

    pub async fn disconnect_one(&self, name: &str, registry: &ToolRegistry) -> bool {
        let removed = self.clients.write().await.remove(name);
        registry.set_upstream_tools(name, Vec::new());
        if let Some(client) = removed {
            client.shutdown().await;
            true
        } else {
            false
        }
    }

    pub async fn call_tool(
        &self,
        upstream_name: &str,
        original_name: &str,
        arguments: Value,
    ) -> Result<ToolOutput> {
        let client = {
            let guard = self.clients.read().await;
            guard.get(upstream_name).cloned()
        };
        let Some(client) = client else {
            bail!("upstream MCP '{upstream_name}' is not connected");
        };
        client.call_tool(original_name, arguments).await
    }

    pub async fn shutdown_all(&self) {
        let clients: Vec<Arc<UpstreamClient>> = {
            let mut guard = self.clients.write().await;
            guard.drain().map(|(_, v)| v).collect()
        };
        for c in clients {
            c.shutdown().await;
        }
    }
}
