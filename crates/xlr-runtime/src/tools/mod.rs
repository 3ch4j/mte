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
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard};

use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;
use xlr_core::{ToolCall, ToolExecutor, ToolOutcome, ToolSchema};

use crate::mcp::{McpManager, McpTool, format_mcp_activation};
use crate::privacy::{DataClassification, PersistKind, PrivacyErrorCode, PrivacySessionState};

pub struct ToolRuntime {
    pub cwd: PathBuf,
    pub protected_paths: Vec<PathBuf>,
    pub api_key: Option<String>,
    pub shell_max_output_bytes: usize,
    /// Read-only directories outside `cwd` that `read` may open (memory shards, global skills).
    pub allowed_read_dirs: Vec<PathBuf>,
    /// Test-only flag: allow `web` to fetch loopback/private addresses for local tests.
    pub web_allow_loopback: bool,
    /// Optional fail-closed privacy state shared with the CLI provider disclosure gate.
    pub privacy: Option<Arc<Mutex<PrivacySessionState>>>,
    /// Optional lazy stdio MCP manager. Config is loaded at startup; no process starts until
    /// explicit activation.
    pub mcp: Option<Arc<tokio::sync::Mutex<McpManager>>>,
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
            privacy: None,
            mcp: None,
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

    pub fn with_privacy(mut self, privacy: Arc<Mutex<PrivacySessionState>>) -> Self {
        self.privacy = Some(privacy);
        self
    }

    pub fn with_mcp(mut self, mcp: Arc<tokio::sync::Mutex<McpManager>>) -> Self {
        self.mcp = Some(mcp);
        self
    }

    fn privacy_lock(&self) -> Option<MutexGuard<'_, PrivacySessionState>> {
        self.privacy.as_ref().map(|state| {
            state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
        })
    }

    fn mcp_try_lock(&self) -> Option<tokio::sync::MutexGuard<'_, McpManager>> {
        self.mcp.as_ref()?.try_lock().ok()
    }

    fn mcp_has_servers(&self) -> bool {
        self.mcp_try_lock().is_some_and(|manager| {
            !manager.servers().is_empty() || !manager.untrusted_project_servers().is_empty()
        })
    }

    fn mcp_server_for_tool(&self, tool_name: &str) -> Option<String> {
        let manager = self.mcp_try_lock()?;
        for server in manager.servers() {
            if manager.active_pid(&server.name).is_none() {
                continue;
            }
            if let Some(tools) = manager.tools(&server.name)
                && tools.iter().any(|tool| tool.name == tool_name)
            {
                return Some(server.name.clone());
            }
        }
        None
    }

    fn check_mcp_privacy(&self, server: &str) -> Result<bool, String> {
        let Some(state) = self.privacy_lock() else {
            return Ok(false);
        };
        state
            .check_mcp_server_access(server)
            .map_err(|denial| denial.to_string())
    }

    fn freeze_mcp_privacy(&self, restricted: bool) {
        if restricted && let Some(mut state) = self.privacy_lock() {
            state.freeze_persistence_before_restricted();
        }
    }

    async fn execute_mcp(&self, args: &Value, cancel: &CancellationToken) -> ToolOutcome {
        let server = match str_arg(args, "server") {
            Ok(server) => server.trim().to_string(),
            Err(message) => return ToolOutcome::error(format!("Error: {message}")),
        };
        if server.is_empty() {
            return ToolOutcome::error("Error: argument \"server\" must be a non-empty string");
        }
        let restricted = match self.check_mcp_privacy(&server) {
            Ok(restricted) => restricted,
            Err(message) => return ToolOutcome::error(format!("Error: {message}")),
        };
        let Some(mcp) = &self.mcp else {
            return ToolOutcome::error("Error: no MCP servers configured");
        };
        let tools = {
            let mut manager = mcp.lock().await;
            match manager.activate(&server, cancel).await {
                Ok(tools) => tools,
                Err(err) => return ToolOutcome::error(format!("Error: {err}")),
            }
        };
        self.freeze_mcp_privacy(restricted);
        ToolOutcome::ok(format_mcp_activation(&server, &tools))
    }

    async fn execute_mcp_tool(
        &self,
        tool_name: &str,
        args: &Value,
        cancel: &CancellationToken,
    ) -> ToolOutcome {
        let Some(mcp) = &self.mcp else {
            return ToolOutcome::error(format!("Error: unknown tool: {tool_name}"));
        };
        let resolved = {
            let manager = mcp.lock().await;
            let mut found = None;
            for server in manager.servers() {
                if manager.active_pid(&server.name).is_none() {
                    continue;
                }
                if let Some(tools) = manager.tools(&server.name)
                    && let Some(tool) = tools.iter().find(|tool| tool.name == tool_name)
                {
                    found = Some((tool.server.clone(), tool.remote_name.clone()));
                    break;
                }
            }
            found
        };
        let Some((server, remote_name)) = resolved else {
            return ToolOutcome::error(format!("Error: unknown tool: {tool_name}"));
        };
        let restricted = match self.check_mcp_privacy(&server) {
            Ok(restricted) => restricted,
            Err(message) => return ToolOutcome::error(format!("Error: {message}")),
        };
        let result = {
            let mut manager = mcp.lock().await;
            manager
                .call_tool(&server, &remote_name, args.clone(), cancel)
                .await
        };
        match result {
            Ok(call) => {
                self.freeze_mcp_privacy(restricted);
                let text = call.text();
                if call.is_error {
                    let message = if text.trim().is_empty() {
                        "MCP tool returned an error".to_string()
                    } else {
                        text
                    };
                    ToolOutcome::error(format!("Error: {message}"))
                } else {
                    ToolOutcome::ok(text)
                }
            }
            Err(err) => ToolOutcome::error(format!("Error: {err}")),
        }
    }

    fn check_shell_privacy(&self) -> Result<(), String> {
        if let Some(state) = self.privacy_lock() {
            state.can_use_shell().map_err(|denial| denial.to_string())?;
        }
        Ok(())
    }

    fn check_web_privacy(&self) -> Result<(), String> {
        if let Some(state) = self.privacy_lock() {
            state.can_use_web().map_err(|denial| denial.to_string())?;
        }
        Ok(())
    }

    /// Returns `Ok(true)` when the read target is restricted and a processing grant is active.
    fn check_read_privacy(&self, args: &Value) -> Result<bool, String> {
        if self.privacy.is_none() {
            return Ok(false);
        }
        let Ok(path) = str_arg(args, "path") else {
            return Ok(false);
        };
        let Ok(real) = crate::guard::real_target_in_with_opts(
            &self.cwd,
            &path,
            &self.protected_paths,
            &self.allowed_read_dirs,
        ) else {
            return Ok(false);
        };
        let Some(state) = self.privacy_lock() else {
            return Ok(false);
        };
        if state.classify_path(&real, Some(&self.cwd)) != DataClassification::Restricted {
            return Ok(false);
        }
        if !state.grants().processing {
            return Err(format!(
                "{}: local processing grant is required to read a restricted path; run /privacy grant processing",
                PrivacyErrorCode::PrivacyProcessingDenied
            ));
        }
        Ok(true)
    }

    fn check_file_mutation_privacy(&self, args: &Value) -> Result<(), String> {
        if self.privacy.is_none() {
            return Ok(());
        }
        let Ok(path) = str_arg(args, "path") else {
            return Ok(());
        };
        let Ok(real) = crate::guard::real_target_in(&self.cwd, &path, &self.protected_paths) else {
            return Ok(());
        };
        let Some(mut state) = self.privacy_lock() else {
            return Ok(());
        };
        if state.classify_path(&real, Some(&self.cwd)) == DataClassification::Restricted {
            if !state.grants().processing {
                return Err(format!(
                    "{}: local processing grant is required to modify a restricted path; run /privacy grant processing",
                    PrivacyErrorCode::PrivacyProcessingDenied
                ));
            }
            state.freeze_persistence_before_restricted();
        }
        if !state.can_persist(PersistKind::WorkspaceWrite) {
            return Err(format!(
                "{}: workspace writes are blocked while restricted data is tainted or persistence is frozen; run /privacy grant persistence",
                PrivacyErrorCode::PrivacyPersistenceDenied
            ));
        }
        Ok(())
    }
}

impl ToolExecutor for ToolRuntime {
    fn schemas(&self) -> Vec<ToolSchema> {
        let mut schemas = vec![
            read::schema(),
            edit::schema(),
            write::schema(),
            shell::schema(),
            search::schema(),
            glob::schema(),
            web::schema(),
        ];
        if let Some(manager) = self.mcp_try_lock() {
            if !manager.servers().is_empty() || !manager.untrusted_project_servers().is_empty() {
                schemas.push(mcp_schema());
            }
            for server in manager.servers() {
                if manager.active_pid(&server.name).is_none() {
                    continue;
                }
                if let Some(tools) = manager.tools(&server.name) {
                    for tool in tools {
                        schemas.push(mcp_tool_schema(tool));
                    }
                }
            }
        }
        schemas
    }

    fn has_tool(&self, name: &str) -> bool {
        match name {
            "read" | "edit" | "write" | "shell" | "search" | "glob" | "web" => true,
            "mcp" => self.mcp_has_servers(),
            other if other.starts_with("mcp__") => self.mcp_server_for_tool(other).is_some(),
            _ => false,
        }
    }

    fn is_mutating(&self, name: &str) -> bool {
        matches!(name, "edit" | "write" | "shell" | "mcp") || name.starts_with("mcp__")
    }

    fn is_read_only_parallel(&self, name: &str) -> bool {
        matches!(name, "read" | "search" | "glob")
    }

    fn preflight(&self, call: &ToolCall, args: &Value) -> Result<(), String> {
        let name = call.function.name.as_str();
        match name {
            "shell" => self.check_shell_privacy(),
            "mcp" => match args.get("server").and_then(Value::as_str) {
                Some(server) if !server.trim().is_empty() => {
                    self.check_mcp_privacy(server.trim()).map(|_| ())
                }
                _ => Ok(()),
            },
            other if other.starts_with("mcp__") => match self.mcp_server_for_tool(other) {
                Some(server) => self.check_mcp_privacy(&server).map(|_| ()),
                None => Ok(()),
            },
            _ => Ok(()),
        }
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
                if let Err(message) = self.check_shell_privacy() {
                    return ToolOutcome::error(format!("Error: {message}"));
                }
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
                "read" => match self.check_read_privacy(args) {
                    Err(message) => ToolOutcome::error(format!("Error: {message}")),
                    Ok(restricted) => {
                        let outcome = outcome_sync(read::run_read_with_allowed(
                            &self.cwd,
                            &self.protected_paths,
                            &self.allowed_read_dirs,
                            args,
                        ));
                        if restricted
                            && !outcome.is_error
                            && let Some(mut state) = self.privacy_lock()
                        {
                            state.freeze_persistence_before_restricted();
                        }
                        outcome
                    }
                },
                "edit" => match self.check_file_mutation_privacy(args) {
                    Err(message) => ToolOutcome::error(format!("Error: {message}")),
                    Ok(()) => outcome_sync(edit::run_edit(&self.cwd, &self.protected_paths, args)),
                },
                "write" => match self.check_file_mutation_privacy(args) {
                    Err(message) => ToolOutcome::error(format!("Error: {message}")),
                    Ok(()) => {
                        outcome_sync(write::run_write(&self.cwd, &self.protected_paths, args))
                    }
                },
                "search" => outcome_sync(search::run_search_with_privacy(
                    &self.cwd,
                    &self.protected_paths,
                    args,
                    cancel,
                    self.privacy.as_ref(),
                )),
                "glob" => outcome_sync(glob::run_glob_with_privacy(
                    &self.cwd,
                    &self.protected_paths,
                    args,
                    cancel,
                    self.privacy.as_ref(),
                )),
                "shell" => {
                    if let Err(message) = self.check_shell_privacy() {
                        return ToolOutcome::error(format!("Error: {message}"));
                    }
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
                    if let Err(message) = self.check_web_privacy() {
                        return ToolOutcome::error(format!("Error: {message}"));
                    }
                    let options = web::WebOptions {
                        allow_loopback: self.web_allow_loopback,
                        ..web::WebOptions::default()
                    };
                    web::run_web(args, cancel, &options).await
                }
                "mcp" => self.execute_mcp(args, cancel).await,
                other if other.starts_with("mcp__") => {
                    self.execute_mcp_tool(other, args, cancel).await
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

fn mcp_schema() -> ToolSchema {
    ToolSchema {
        name: "mcp".to_string(),
        description: "Activate a configured stdio MCP server on demand and list its tools. Discovered tools are exposed as `mcp__<server>__<tool>`.".to_string(),
        parameters: json!({
            "type": "object",
            "properties": {
                "server": {"type": "string", "description": "Configured MCP server name"}
            },
            "required": ["server"]
        }),
    }
}

fn mcp_tool_schema(tool: &McpTool) -> ToolSchema {
    let description = if tool.description.trim().is_empty() {
        format!(
            "MCP tool \"{}\" from server \"{}\"",
            tool.remote_name, tool.server
        )
    } else {
        tool.description.clone()
    };
    ToolSchema {
        name: tool.name.clone(),
        description,
        parameters: tool
            .input_schema
            .clone()
            .unwrap_or_else(|| json!({"type": "object", "properties": {}})),
    }
}

pub(crate) fn privacy_classify(
    privacy: Option<&Arc<Mutex<PrivacySessionState>>>,
    path: &Path,
    cwd: &Path,
) -> DataClassification {
    match privacy {
        Some(state) => state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .classify_path(path, Some(cwd)),
        None => DataClassification::Standard,
    }
}

pub(crate) fn privacy_explicit_path_restricted(
    privacy: Option<&Arc<Mutex<PrivacySessionState>>>,
    path: &Path,
    cwd: &Path,
) -> bool {
    if privacy.is_none() {
        return false;
    }
    if privacy_classify(privacy, path, cwd) == DataClassification::Restricted {
        return true;
    }
    // Directory-scoped glob rules such as `restricted/**` do not necessarily match the
    // directory path itself; probe one synthetic child so an explicit restricted directory is
    // denied as a whole instead of silently returning no matches.
    path.is_dir()
        && privacy_classify(privacy, &path.join(".xlr-privacy-probe"), cwd)
            == DataClassification::Restricted
}

pub(crate) fn privacy_processing_granted(
    privacy: Option<&Arc<Mutex<PrivacySessionState>>>,
) -> bool {
    privacy.is_some_and(|state| {
        state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .grants()
            .processing
    })
}

pub(crate) fn privacy_freeze_before_restricted(privacy: Option<&Arc<Mutex<PrivacySessionState>>>) {
    if let Some(state) = privacy {
        state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .freeze_persistence_before_restricted();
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
            privacy: None,
            mcp: None,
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
        assert!(runtime.is_mutating("mcp"));
        assert!(runtime.is_mutating("mcp__mock__echo"));
        assert!(!runtime.is_mutating("web"));
        assert!(runtime.is_read_only_parallel("read"));
        assert!(runtime.is_read_only_parallel("search"));
        assert!(runtime.is_read_only_parallel("glob"));
        assert!(!runtime.is_read_only_parallel("web"));
        assert!(!runtime.is_read_only_parallel("mcp"));
        assert!(!runtime.is_read_only_parallel("mcp__mock__echo"));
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
            privacy: None,
            mcp: None,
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

    fn privacy_runtime(
        cwd: &std::path::Path,
        policy: crate::privacy::PrivacyPolicy,
    ) -> (ToolRuntime, Arc<Mutex<PrivacySessionState>>) {
        let state = Arc::new(Mutex::new(PrivacySessionState::new(cwd, policy, &[])));
        let runtime = ToolRuntime::new(cwd.to_path_buf(), Vec::new(), None)
            .with_allowed_read_dirs(Vec::new())
            .with_privacy(state.clone());
        (runtime, state)
    }

    fn restricted_policy() -> crate::privacy::PrivacyPolicy {
        crate::privacy::PrivacyPolicy {
            restricted_paths: vec!["restricted".to_string(), "restricted/**".to_string()],
            ..crate::privacy::PrivacyPolicy::default()
        }
    }

    async fn execute_tool(runtime: &ToolRuntime, name: &str, args: Value) -> xlr_core::ToolOutcome {
        let call = ToolCall::new("call", name, args.to_string());
        runtime
            .execute(&call, &args, &CancellationToken::new())
            .await
    }

    #[tokio::test]
    async fn privacy_read_requires_processing_grant_and_freezes_persistence() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().join("work");
        std::fs::create_dir_all(cwd.join("restricted")).unwrap();
        std::fs::write(cwd.join("restricted/secret.txt"), "RESTRICTED_SECRET_BODY").unwrap();
        let (runtime, state) = privacy_runtime(&cwd, restricted_policy());

        let outcome =
            execute_tool(&runtime, "read", json!({"path": "restricted/secret.txt"})).await;
        assert!(outcome.is_error, "{}", outcome.result);
        assert!(
            outcome.result.contains("PRIVACY_PROCESSING_DENIED"),
            "{}",
            outcome.result
        );
        assert!(!outcome.result.contains("RESTRICTED_SECRET_BODY"));
        {
            let state = state.lock().unwrap();
            assert!(!state.is_tainted());
            assert!(!state.is_persistence_frozen());
        }

        state.lock().unwrap().grant_processing();
        let outcome =
            execute_tool(&runtime, "read", json!({"path": "restricted/secret.txt"})).await;
        assert!(!outcome.is_error, "{}", outcome.result);
        assert_eq!(outcome.result, "RESTRICTED_SECRET_BODY");
        let state = state.lock().unwrap();
        assert!(state.is_tainted());
        assert!(state.is_persistence_frozen());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn privacy_denies_symlink_inside_workspace_to_restricted_file() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().join("work");
        std::fs::create_dir_all(cwd.join("restricted")).unwrap();
        std::fs::write(cwd.join("restricted/secret.txt"), "SYMLINK_SECRET_BODY").unwrap();
        std::os::unix::fs::symlink(cwd.join("restricted/secret.txt"), cwd.join("link.txt"))
            .unwrap();
        let (runtime, state) = privacy_runtime(&cwd, restricted_policy());
        let outcome = execute_tool(&runtime, "read", json!({"path": "link.txt"})).await;
        assert!(outcome.is_error, "{}", outcome.result);
        assert!(
            outcome.result.contains("PRIVACY_PROCESSING_DENIED"),
            "{}",
            outcome.result
        );
        assert!(!outcome.result.contains("SYMLINK_SECRET_BODY"));
        assert!(!state.lock().unwrap().is_tainted());
    }

    #[tokio::test]
    async fn privacy_search_and_glob_skip_restricted_paths_without_processing_grant() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().join("work");
        std::fs::create_dir_all(cwd.join("restricted")).unwrap();
        std::fs::write(cwd.join("restricted/secret.txt"), "NEEDLE SECRET_BODY\n").unwrap();
        std::fs::write(cwd.join("normal.txt"), "NEEDLE public\n").unwrap();
        let (runtime, state) = privacy_runtime(&cwd, restricted_policy());

        let outcome = execute_tool(&runtime, "search", json!({"pattern": "NEEDLE"})).await;
        assert!(!outcome.is_error, "{}", outcome.result);
        assert!(outcome.result.contains("normal.txt:1:NEEDLE public"));
        assert!(!outcome.result.contains("secret.txt"), "{}", outcome.result);
        assert!(
            !outcome.result.contains("SECRET_BODY"),
            "{}",
            outcome.result
        );

        let outcome = execute_tool(&runtime, "glob", json!({"pattern": "**/*"})).await;
        assert!(!outcome.is_error, "{}", outcome.result);
        assert_eq!(outcome.result, "normal.txt");

        let outcome = execute_tool(
            &runtime,
            "search",
            json!({"pattern": "NEEDLE", "path": "restricted"}),
        )
        .await;
        assert!(outcome.is_error, "{}", outcome.result);
        assert!(
            outcome.result.contains("PRIVACY_PROCESSING_DENIED"),
            "{}",
            outcome.result
        );

        let outcome = execute_tool(
            &runtime,
            "glob",
            json!({"pattern": "**/*", "path": "restricted"}),
        )
        .await;
        assert!(outcome.is_error, "{}", outcome.result);
        assert!(
            outcome.result.contains("PRIVACY_PROCESSING_DENIED"),
            "{}",
            outcome.result
        );
        assert!(!state.lock().unwrap().is_tainted());

        // With a processing grant restricted results are allowed and freeze persistence.
        state.lock().unwrap().grant_processing();
        let outcome = execute_tool(&runtime, "search", json!({"pattern": "NEEDLE"})).await;
        assert!(!outcome.is_error, "{}", outcome.result);
        assert!(
            outcome
                .result
                .contains("restricted/secret.txt:1:NEEDLE SECRET_BODY")
        );
        assert!(state.lock().unwrap().is_tainted());
        assert!(state.lock().unwrap().is_persistence_frozen());

        let outcome = execute_tool(&runtime, "glob", json!({"pattern": "**/*"})).await;
        assert!(!outcome.is_error, "{}", outcome.result);
        assert!(
            outcome.result.contains("restricted/secret.txt"),
            "{}",
            outcome.result
        );
    }

    #[tokio::test]
    async fn privacy_edit_and_write_deny_restricted_and_frozen_workspace_writes() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().join("work");
        std::fs::create_dir_all(cwd.join("restricted")).unwrap();
        std::fs::write(cwd.join("restricted/secret.txt"), "before").unwrap();
        let (runtime, state) = privacy_runtime(&cwd, restricted_policy());

        let outcome = execute_tool(
            &runtime,
            "edit",
            json!({"path": "restricted/secret.txt", "old_text": "before", "new_text": "after"}),
        )
        .await;
        assert!(outcome.is_error);
        assert!(
            outcome.result.contains("PRIVACY_PROCESSING_DENIED"),
            "{}",
            outcome.result
        );
        assert_eq!(
            std::fs::read_to_string(cwd.join("restricted/secret.txt")).unwrap(),
            "before"
        );

        let outcome = execute_tool(
            &runtime,
            "write",
            json!({"path": "restricted/new.txt", "content": "LEAKED"}),
        )
        .await;
        assert!(outcome.is_error);
        assert!(
            outcome.result.contains("PRIVACY_PROCESSING_DENIED"),
            "{}",
            outcome.result
        );
        assert!(!cwd.join("restricted/new.txt").exists());

        // Processing grant alone freezes persistence for the restricted edit -> denied.
        state.lock().unwrap().grant_processing();
        let outcome = execute_tool(
            &runtime,
            "edit",
            json!({"path": "restricted/secret.txt", "old_text": "before", "new_text": "after"}),
        )
        .await;
        assert!(outcome.is_error);
        assert!(
            outcome.result.contains("PRIVACY_PERSISTENCE_DENIED"),
            "{}",
            outcome.result
        );
        assert_eq!(
            std::fs::read_to_string(cwd.join("restricted/secret.txt")).unwrap(),
            "before"
        );

        // Any standard workspace write is denied while persistence is frozen.
        let outcome = execute_tool(
            &runtime,
            "write",
            json!({"path": "plain.txt", "content": "nope"}),
        )
        .await;
        assert!(outcome.is_error);
        assert!(
            outcome.result.contains("PRIVACY_PERSISTENCE_DENIED"),
            "{}",
            outcome.result
        );
        assert!(!cwd.join("plain.txt").exists());

        // A fresh session with processing+persistence grants can edit the restricted file.
        let (runtime2, state2) = privacy_runtime(&cwd, restricted_policy());
        state2.lock().unwrap().grant_processing();
        state2.lock().unwrap().grant_persistence();
        let outcome = execute_tool(
            &runtime2,
            "edit",
            json!({"path": "restricted/secret.txt", "old_text": "before", "new_text": "after"}),
        )
        .await;
        assert!(!outcome.is_error, "{}", outcome.result);
        assert_eq!(
            std::fs::read_to_string(cwd.join("restricted/secret.txt")).unwrap(),
            "after"
        );
        assert!(state2.lock().unwrap().is_tainted());
        assert!(!state2.lock().unwrap().is_persistence_frozen());
    }

    #[tokio::test]
    async fn privacy_blocks_shell_before_execution_and_web_before_fetch() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().join("work");
        std::fs::create_dir_all(&cwd).unwrap();
        let policy = crate::privacy::PrivacyPolicy {
            privacy_mode: true,
            ..crate::privacy::PrivacyPolicy::default()
        };
        let (runtime, _state) = privacy_runtime(&cwd, policy);
        let shell_args = json!({"command": "touch shell_ran.txt"});
        let shell_call = ToolCall::new("call_shell", "shell", shell_args.to_string());
        let preflight = runtime.preflight(&shell_call, &shell_args);
        assert!(
            preflight
                .as_ref()
                .is_err_and(|message| message.contains("PRIVACY_BASH_BLOCKED")),
            "{preflight:?}"
        );
        let outcome = runtime
            .execute(&shell_call, &shell_args, &CancellationToken::new())
            .await;
        assert!(outcome.is_error);
        assert!(
            outcome.result.contains("PRIVACY_BASH_BLOCKED"),
            "{}",
            outcome.result
        );
        assert!(!cwd.join("shell_ran.txt").exists());

        let web_args = json!({"url": "http://127.0.0.1:9/nope"});
        let outcome = execute_tool(&runtime, "web", web_args).await;
        assert!(outcome.is_error);
        assert!(
            outcome.result.contains("PRIVACY_WEB_BLOCKED"),
            "{}",
            outcome.result
        );
    }
}
