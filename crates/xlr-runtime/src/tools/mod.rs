//! Built-in tools: `read`, `edit`, `write`, `shell`, `search`, `glob`, `web`.
//! Tool names and parameters match the v2 7-tool contract.

pub mod edit;
pub mod glob;
pub mod read;
pub mod search;
pub mod shell;
pub mod web;
pub mod write;

use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;

use serde_json::Value;
use tokio_util::sync::CancellationToken;
use xlr_core::{ToolCall, ToolExecutor, ToolOutcome, ToolSchema};

pub struct ToolRuntime {
    pub cwd: PathBuf,
    pub protected_paths: Vec<PathBuf>,
    pub api_key: Option<String>,
    pub shell_max_output_bytes: usize,
    /// Read-only directories outside `cwd` that `read` may open (memory shards, global skills).
    pub allowed_read_dirs: Vec<PathBuf>,
    /// Test-only flag: allow `web` to fetch loopback/private addresses for local tests.
    pub web_allow_loopback: bool,
}

impl ToolRuntime {
    pub fn new(cwd: PathBuf, protected_paths: Vec<PathBuf>, api_key: Option<String>) -> Self {
        let env: std::collections::BTreeMap<String, String> = std::env::vars().collect();
        let xlr_dir = crate::config::xlr_config_dir(&env);
        let allowed_read_dirs = vec![xlr_dir.join("memory"), xlr_dir.join("skills")];
        Self {
            cwd,
            protected_paths,
            api_key,
            shell_max_output_bytes: shell::MAX_OUTPUT_BYTES,
            allowed_read_dirs,
            web_allow_loopback: false,
        }
    }

    pub fn with_allowed_read_dirs(mut self, dirs: Vec<PathBuf>) -> Self {
        self.allowed_read_dirs = dirs;
        self
    }

    pub fn with_web_allow_loopback(mut self, allow: bool) -> Self {
        self.web_allow_loopback = allow;
        self
    }

    pub fn with_allow_loopback(mut self, allow: bool) -> Self {
        self.web_allow_loopback = allow;
        self
    }
}

impl ToolExecutor for ToolRuntime {
    fn schemas(&self) -> Vec<ToolSchema> {
        vec![
            read::schema(),
            edit::schema(),
            write::schema(),
            shell::schema(),
            search::schema(),
            glob::schema(),
            web::schema(),
        ]
    }

    fn has_tool(&self, name: &str) -> bool {
        matches!(
            name,
            "read" | "edit" | "write" | "shell" | "search" | "glob" | "web"
        )
    }

    fn is_mutating(&self, name: &str) -> bool {
        matches!(name, "edit" | "write" | "shell")
    }

    fn is_read_only_parallel(&self, name: &str) -> bool {
        matches!(name, "read" | "search" | "glob")
    }

    fn execute_with_output<'a>(
        &'a self,
        call: &'a ToolCall,
        args: &'a Value,
        cancel: &'a CancellationToken,
        on_output: &'a mut dyn FnMut(&str),
    ) -> Pin<Box<dyn Future<Output = ToolOutcome> + 'a>> {
        if call.function.name == "shell" {
            return Box::pin(async move {
                shell::run_shell_streaming(
                    &self.cwd,
                    self.api_key.as_deref(),
                    args,
                    cancel,
                    self.shell_max_output_bytes,
                    on_output,
                )
                .await
            });
        }
        self.execute(call, args, cancel)
    }

    fn execute<'a>(
        &'a self,
        call: &'a ToolCall,
        args: &'a Value,
        cancel: &'a CancellationToken,
    ) -> Pin<Box<dyn Future<Output = ToolOutcome> + 'a>> {
        Box::pin(async move {
            let name = call.function.name.as_str();
            match name {
                "read" => outcome_sync(read::run_read_with_allowed(
                    &self.cwd,
                    &self.protected_paths,
                    &self.allowed_read_dirs,
                    args,
                )),
                "edit" => outcome_sync(edit::run_edit(&self.cwd, &self.protected_paths, args)),
                "write" => outcome_sync(write::run_write(&self.cwd, &self.protected_paths, args)),
                "search" => outcome_sync(search::run_search(
                    &self.cwd,
                    &self.protected_paths,
                    args,
                    cancel,
                )),
                "glob" => outcome_sync(glob::run_glob(
                    &self.cwd,
                    &self.protected_paths,
                    args,
                    cancel,
                )),
                "shell" => {
                    shell::run_shell(
                        &self.cwd,
                        self.api_key.as_deref(),
                        args,
                        cancel,
                        self.shell_max_output_bytes,
                    )
                    .await
                }
                "web" => {
                    let options = web::WebOptions {
                        allow_loopback: self.web_allow_loopback,
                        ..web::WebOptions::default()
                    };
                    web::run_web(args, cancel, &options).await
                }
                other => ToolOutcome::error(format!("Error: unknown tool: {other}")),
            }
        })
    }
}

fn outcome_sync(result: Result<String, String>) -> ToolOutcome {
    match result {
        Ok(text) => ToolOutcome::ok(text),
        Err(message) => ToolOutcome::error(format!("Error: {message}")),
    }
}

pub fn str_arg(args: &Value, key: &str) -> Result<String, String> {
    match args.get(key) {
        Some(Value::String(value)) => Ok(value.clone()),
        _ => Err(format!(
            "argument \"{key}\" is required and must be a string"
        )),
    }
}

pub fn opt_str_arg(args: &Value, key: &str) -> Result<Option<String>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(format!("argument \"{key}\" must be a string")),
    }
}

pub fn opt_bool_arg(args: &Value, key: &str) -> Result<Option<bool>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(*value)),
        Some(_) => Err(format!("argument \"{key}\" must be a boolean")),
    }
}

/// Optional positive integer argument (null/missing -> default; 0, negative, float, string rejected).
pub fn opt_positive_int_arg(args: &Value, key: &str, default: usize) -> Result<usize, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(Value::Number(number)) => {
            let Some(value) = number.as_i64() else {
                return Err(format!("argument \"{key}\" must be a positive integer"));
            };
            if value < 1 {
                return Err(format!("argument \"{key}\" must be a positive integer"));
            }
            Ok(usize::try_from(value).unwrap_or(usize::MAX))
        }
        Some(_) => Err(format!("argument \"{key}\" must be a positive integer")),
    }
}

pub fn opt_nonneg_int_arg(
    args: &Value,
    key: &str,
    default: usize,
    max: usize,
) -> Result<usize, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(Value::Number(number)) => {
            let Some(value) = number.as_i64() else {
                return Err(format!(
                    "argument \"{key}\" must be an integer between 0 and {max}"
                ));
            };
            if value < 0 || value > max as i64 {
                return Err(format!(
                    "argument \"{key}\" must be an integer between 0 and {max}"
                ));
            }
            Ok(value as usize)
        }
        Some(_) => Err(format!(
            "argument \"{key}\" must be an integer between 0 and {max}"
        )),
    }
}

pub fn optional_number_arg(args: &Value, key: &str) -> Result<Option<f64>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(number)) => number
            .as_f64()
            .map(Some)
            .ok_or_else(|| format!("argument \"{key}\" must be a number")),
        Some(_) => Err(format!("argument \"{key}\" must be a number")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn argument_helpers_enforce_types_and_positive_integers() {
        let args = json!({"a": "x", "n": 3, "zero": 0, "neg": -1, "float": 1.5, "bool": true, "null": null});
        assert_eq!(str_arg(&args, "a").unwrap(), "x");
        assert!(str_arg(&args, "n").is_err());
        assert_eq!(opt_positive_int_arg(&args, "n", 1).unwrap(), 3);
        assert_eq!(opt_positive_int_arg(&args, "null", 7).unwrap(), 7);
        assert_eq!(opt_positive_int_arg(&args, "missing", 7).unwrap(), 7);
        assert!(opt_positive_int_arg(&args, "zero", 1).is_err());
        assert!(opt_positive_int_arg(&args, "neg", 1).is_err());
        assert!(opt_positive_int_arg(&args, "float", 1).is_err());
        assert_eq!(opt_bool_arg(&args, "bool").unwrap(), Some(true));
        assert!(opt_bool_arg(&args, "a").is_err());
        assert_eq!(opt_nonneg_int_arg(&args, "n", 0, 10).unwrap(), 3);
        assert!(opt_nonneg_int_arg(&args, "n", 0, 2).is_err());
        assert!(optional_number_arg(&args, "float").unwrap().is_some());
        assert!(optional_number_arg(&args, "a").is_err());
    }

    #[tokio::test]
    async fn runtime_read_tool_uses_allowed_read_dirs_and_metadata_helpers() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().join("work");
        let memory = dir.path().join("xlr/memory/proj");
        let skills = dir.path().join("xlr/skills/demo");
        std::fs::create_dir_all(&cwd).unwrap();
        std::fs::create_dir_all(&memory).unwrap();
        std::fs::create_dir_all(&skills).unwrap();
        std::fs::write(memory.join("index.md"), "memory index\n").unwrap();
        std::fs::write(skills.join("SKILL.md"), "skill body\n").unwrap();
        let runtime = ToolRuntime {
            cwd,
            protected_paths: Vec::new(),
            api_key: None,
            shell_max_output_bytes: shell::MAX_OUTPUT_BYTES,
            allowed_read_dirs: vec![dir.path().join("xlr/memory"), dir.path().join("xlr/skills")],
            web_allow_loopback: false,
        };
        let cancel = CancellationToken::new();
        let call = ToolCall::new(
            "c1",
            "read",
            serde_json::json!({
                "path": memory.join("index.md").to_str().unwrap()
            })
            .to_string(),
        );
        let args = serde_json::json!({
            "path": memory.join("index.md").to_str().unwrap()
        });
        let outcome = runtime.execute(&call, &args, &cancel).await;
        assert!(!outcome.is_error, "{}", outcome.result);
        assert_eq!(outcome.result, "memory index\n");
        let skill_args = serde_json::json!({
            "path": skills.join("SKILL.md").to_str().unwrap()
        });
        let call = ToolCall::new("c2", "read", skill_args.to_string());
        let outcome = runtime.execute(&call, &skill_args, &cancel).await;
        assert!(!outcome.is_error, "{}", outcome.result);
        assert_eq!(outcome.result, "skill body\n");
        assert!(runtime.is_mutating("edit"));
        assert!(runtime.is_mutating("write"));
        assert!(runtime.is_mutating("shell"));
        assert!(!runtime.is_mutating("web"));
        assert!(runtime.is_read_only_parallel("read"));
        assert!(runtime.is_read_only_parallel("search"));
        assert!(runtime.is_read_only_parallel("glob"));
        assert!(!runtime.is_read_only_parallel("web"));
    }

    #[test]
    fn built_in_roster_is_exact_seven_with_concise_schema_budget() {
        let runtime = ToolRuntime {
            cwd: PathBuf::from("."),
            protected_paths: Vec::new(),
            api_key: None,
            shell_max_output_bytes: shell::MAX_OUTPUT_BYTES,
            allowed_read_dirs: Vec::new(),
            web_allow_loopback: false,
        };
        let schemas = runtime.schemas();
        let names: Vec<&str> = schemas.iter().map(|schema| schema.name.as_str()).collect();
        assert_eq!(
            names,
            ["read", "edit", "write", "shell", "search", "glob", "web"]
        );
        for removed in ["memory", "task", "skill", "subagent"] {
            assert!(!runtime.has_tool(removed));
        }
        let total: usize = schemas
            .iter()
            .map(|schema| serde_json::to_string(&schema.to_wire()).unwrap().len())
            .sum();
        assert!(
            (3_200..=4_200).contains(&total),
            "7-tool schema wire bytes out of budget: {total}"
        );
    }
}
