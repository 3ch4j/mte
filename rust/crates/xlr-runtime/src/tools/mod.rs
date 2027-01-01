//! Slice 1 built-in tools: `read`, `search`, `glob`, `shell`.
//! Tool names and parameters match the TypeScript `xlr` tool contract.

pub mod glob;
pub mod read;
pub mod search;
pub mod shell;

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
}

impl ToolRuntime {
    pub fn new(cwd: PathBuf, protected_paths: Vec<PathBuf>, api_key: Option<String>) -> Self {
        Self {
            cwd,
            protected_paths,
            api_key,
            shell_max_output_bytes: shell::MAX_OUTPUT_BYTES,
        }
    }
}

impl ToolExecutor for ToolRuntime {
    fn schemas(&self) -> Vec<ToolSchema> {
        vec![
            read::schema(),
            search::schema(),
            glob::schema(),
            shell::schema(),
        ]
    }

    fn has_tool(&self, name: &str) -> bool {
        matches!(name, "read" | "search" | "glob" | "shell")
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
                "read" => outcome_sync(read::run_read(&self.cwd, &self.protected_paths, args)),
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
}
