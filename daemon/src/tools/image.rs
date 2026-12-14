use anyhow::{bail, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Deserialize;
use serde_json::{json, Value};
use std::fs::{self, File};
use std::io::Read;
use std::path::Path;

use crate::registry::ToolDefinition;
use crate::tools::{ImageContent, ToolContext, ToolOutput};

const MAX_IMAGES: usize = 8;
const MAX_IMAGE_BYTES: usize = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES: usize = 8 * 1024 * 1024;

pub fn definitions() -> Vec<ToolDefinition> {
    vec![ToolDefinition {
        name: "read_image".to_string(),
        description: "Read local JPG, PNG, WebP or GIF images as actual MCP image attachments (读取图片/参考图). Pass path for one file or a non-recursive folder, or paths for an explicit ordered batch. At most 8 images, 4 MiB each and 8 MiB total; no resizing. Only allowed_roots.".to_string(),
        input_schema: json!({
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "Image file or directory of images; directory is read non-recursively in filename order." },
                "paths": { "type": "array", "items": { "type": "string" }, "minItems": 1, "maxItems": MAX_IMAGES, "description": "Explicit image file paths in desired order." }
            },
            "oneOf": [
                { "required": ["path"] },
                { "required": ["paths"] }
            ],
            "additionalProperties": false
        }),
    }]
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadImageArgs {
    path: Option<String>,
    paths: Option<Vec<String>>,
}

pub async fn read_image(ctx: &ToolContext, args: Value) -> Result<ToolOutput> {
    let params: ReadImageArgs =
        serde_json::from_value(args).context("invalid read_image arguments")?;
    let ctx = ctx.clone();
    tokio::task::spawn_blocking(move || read_images(&ctx, params)).await?
}

fn supported_extension(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|s| s.to_str())
            .map(str::to_ascii_lowercase)
            .as_deref(),
        Some("jpg" | "jpeg" | "png" | "webp" | "gif")
    )
}

pub(crate) fn image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else {
        None
    }
}

fn read_images(ctx: &ToolContext, args: ReadImageArgs) -> Result<ToolOutput> {
    let paths = match (args.path, args.paths) {
        (Some(path), None) => {
            let resolved = ctx.resolve_existing(&path)?;
            if resolved.is_dir() {
                let mut entries = Vec::new();
                for entry in fs::read_dir(&resolved)? {
                    let entry = entry?;
                    let path = entry.path();
                    let file_type = entry.file_type()?;
                    if supported_extension(&path) && (file_type.is_file() || file_type.is_symlink())
                    {
                        entries.push(path);
                        if entries.len() > MAX_IMAGES {
                            bail!("folder contains more than {MAX_IMAGES} images; use list_dir and paths to read smaller batches");
                        }
                    }
                }
                entries.sort();
                entries
                    .into_iter()
                    .map(|path| {
                        path.into_os_string()
                            .into_string()
                            .map_err(|_| anyhow::anyhow!("image path is not valid Unicode"))
                    })
                    .collect::<Result<Vec<_>>>()?
            } else {
                vec![path]
            }
        }
        (None, Some(paths)) => paths,
        _ => bail!("invalid read_image arguments: provide exactly one of path or paths"),
    };

    if paths.is_empty() || paths.len() > MAX_IMAGES {
        bail!("invalid read_image arguments: choose 1 to {MAX_IMAGES} images");
    }

    let mut images = Vec::with_capacity(paths.len());
    let mut total = 0;
    let mut summary = Vec::with_capacity(paths.len());
    for raw in paths {
        let path = ctx.resolve_existing(&raw)?;
        if !path.is_file() {
            bail!("target is not a regular image file: {}", path.display());
        }
        let limit = MAX_IMAGE_BYTES.min(MAX_TOTAL_BYTES - total);
        let file = File::open(&path)?;
        if file.metadata()?.len() > limit as u64 {
            bail!("image or batch byte limit exceeded (4 MiB per image, 8 MiB total); choose smaller images or batches: {}", path.display());
        }
        let mut bytes = Vec::new();
        file.take(limit as u64 + 1).read_to_end(&mut bytes)?;
        if bytes.len() > limit {
            bail!("image or batch byte limit exceeded: {}", path.display());
        }
        let mime = image_mime(&bytes)
            .with_context(|| format!("unsupported image signature: {}", path.display()))?;
        total += bytes.len();
        summary.push(format!(
            "{}. {} ({}, {} bytes)",
            images.len() + 1,
            path.file_name()
                .unwrap_or(path.as_os_str())
                .to_string_lossy(),
            mime,
            bytes.len()
        ));
        images.push(ImageContent {
            mime_type: mime.to_string(),
            data: STANDARD.encode(&bytes),
        });
    }

    let mut output = ToolOutput::ok(format!(
        "Read {} image(s) in this order (image content follows):\n{}",
        images.len(),
        summary.join("\n")
    ));
    output.images = images;
    Ok(output)
}
