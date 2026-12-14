use anyhow::{bail, Context, Result};
use serde::Serialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tempfile::NamedTempFile;

use crate::registry::ToolDefinition;
use crate::tools::{image::image_mime, ToolContext};

pub const MAX_DOWNLOAD_BYTES: usize = 32 * 1024 * 1024;
static SAVE_LOCK: Mutex<()> = Mutex::new(());

pub fn definitions() -> Vec<ToolDefinition> {
    vec![ToolDefinition {
        name: "download_image".to_string(),
        description: "Save generated images from the latest image reply in the current ChatGPT or Gemini conversation, ONLY when explicitly requested (下载生成图片/保存原图). Bridge handles capture; daemon saves to the anima start/restart working directory by default, within allowed_roots. Omit index to save all (max 8), use 1-based index for a specific image; force=true only for an explicitly requested repeat download. Identical SHA256 content is skipped by default. Never overwrite or auto-save every generation.".to_string(),
        input_schema: json!({
            "type": "object",
            "properties": {
                "directory": { "type": "string", "description": "Optional destination directory within allowed_roots; relative paths are resolved against the daemon launch directory." },
                "index": { "type": "integer", "minimum": 1, "description": "1-based image in the latest generated image reply; omit for all." },
                "force": { "type": "boolean", "default": false, "description": "Skip duplicate detection only when the user requests a repeat download. Always allocate a new filename." },
                "require_original": { "type": "boolean", "default": false, "description": "Fail instead of saving the displayed image if no explicit original/download URL is available." }
            },
            "additionalProperties": false
        }),
    }]
}

#[derive(Debug, Serialize)]
pub struct SavedImage {
    pub path: PathBuf,
    pub sha256: String,
    pub bytes: usize,
    pub mime_type: &'static str,
    pub skipped: bool,
}

pub async fn save_image(
    ctx: ToolContext,
    directory: Option<String>,
    force: bool,
    bytes: Vec<u8>,
) -> Result<SavedImage> {
    tokio::task::spawn_blocking(move || save(&ctx, directory.as_deref(), force, &bytes)).await?
}

fn destination(ctx: &ToolContext, directory: Option<&str>) -> Result<PathBuf> {
    let requested = match directory {
        Some(raw) if raw.trim().is_empty() => bail!("download directory must not be empty"),
        Some(raw) => ctx.download_dir.join(raw),
        None => ctx.download_dir.clone(),
    };
    let raw = requested
        .to_str()
        .context("invalid Unicode download path")?;
    let resolved = ctx.resolve_for_write(raw)?;
    fs::create_dir_all(&resolved)?;
    let canonical = ctx.resolve_existing(raw)?;
    if !canonical.is_dir() {
        bail!("download destination is not a directory");
    }
    Ok(canonical)
}

fn existing_image(directory: &Path, bytes: &[u8], hash: &[u8]) -> Result<Option<PathBuf>> {
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        if !entry.file_type()?.is_file() {
            continue;
        }
        let path = entry.path();
        let extension = path
            .extension()
            .and_then(|s| s.to_str())
            .map(str::to_ascii_lowercase);
        if !matches!(
            extension.as_deref(),
            Some("png" | "jpg" | "jpeg" | "webp" | "gif")
        ) || entry.metadata()?.len() != bytes.len() as u64
        {
            continue;
        }
        let mut candidate = Vec::new();
        File::open(&path)?
            .take(MAX_DOWNLOAD_BYTES as u64 + 1)
            .read_to_end(&mut candidate)?;
        if &Sha256::digest(&candidate)[..] == hash {
            return Ok(Some(path));
        }
    }
    Ok(None)
}

fn save(
    ctx: &ToolContext,
    directory: Option<&str>,
    force: bool,
    bytes: &[u8],
) -> Result<SavedImage> {
    if bytes.is_empty() || bytes.len() > MAX_DOWNLOAD_BYTES {
        bail!("invalid image size (maximum 32 MiB)");
    }
    let mime = image_mime(bytes).context("unsupported image signature")?;
    let extension = match mime {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        _ => bail!("unsupported image format"),
    };
    let digest = Sha256::digest(bytes);
    let hash = format!("{digest:x}");

    // Serialize duplicate detection and allocation even when several tabs save
    // concurrently. The final persist also refuses to overwrite any file made
    // by an external process between the check and the write.
    let _guard = SAVE_LOCK
        .lock()
        .map_err(|_| anyhow::anyhow!("image save lock poisoned"))?;
    let dir = destination(ctx, directory)?;
    let result = |path, skipped| SavedImage {
        path,
        sha256: hash.clone(),
        bytes: bytes.len(),
        mime_type: mime,
        skipped,
    };

    let duplicate = if force {
        None
    } else {
        existing_image(&dir, bytes, &digest)?
    };
    if let Some(path) = duplicate {
        return Ok(result(path, true));
    }

    let mut temp = NamedTempFile::new_in(&dir)?;
    temp.write_all(bytes)?;
    temp.as_file().sync_all()?;
    for index in 1..=999_999 {
        let target = dir.join(format!("生成图_{index:03}.{extension}"));
        match temp.persist_noclobber(&target) {
            Ok(_) => return Ok(result(target, false)),
            Err(err) if err.error.kind() == ErrorKind::AlreadyExists => {
                temp = err.file;
            }
            Err(err) => return Err(err.error.into()),
        }
    }
    bail!("no unused image filename available")
}
