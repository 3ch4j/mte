//! Turn loop, exact tool-call/tool-result invariant, and the Issue #121 truncation contract.

use std::future::Future;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::pin::Pin;
use std::sync::Arc;
use std::task::Poll;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use crate::clip::{MAX_RESULT, clip};
use crate::types::{
    ChatRequest, FinishReason, Message, ModelReply, ProviderError, Role, StreamDelta, ToolCall,
    ToolSchema, Usage,
};

/// Events emitted by the agent loop. The serialized form matches `xlr -p --json` NDJSON events.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AgentEvent {
    Text {
        delta: String,
    },
    Reasoning {
        delta: String,
    },
    ToolStart {
        call: ToolCall,
    },
    ToolEnd {
        call: ToolCall,
        result: String,
        error: bool,
    },
    /// Live output chunk from a running tool (currently `shell`); additive and best-effort.
    ToolOutput {
        call_id: String,
        chunk: String,
    },
    Usage {
        usage: Usage,
    },
    Error {
        message: String,
    },
    End,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ToolOutcome {
    pub result: String,
    pub is_error: bool,
}

impl ToolOutcome {
    pub fn ok(result: impl Into<String>) -> Self {
        Self {
            result: result.into(),
            is_error: false,
        }
    }

    pub fn error(result: impl Into<String>) -> Self {
        Self {
            result: result.into(),
            is_error: true,
        }
    }
}

/// Streaming model provider. One boxed future keeps the trait concrete and object-agnostic.
pub trait ChatProvider {
    fn complete_turn<'a>(
        &'a self,
        request: &'a ChatRequest,
        cancel: &'a CancellationToken,
        on_delta: &'a mut dyn FnMut(StreamDelta),
    ) -> Pin<Box<dyn Future<Output = Result<ModelReply, ProviderError>> + 'a>>;
}

/// Approval callback for mutating tools. Returning `Err(reason)` denies the call without running
/// it: a reason already starting with `denied` is emitted verbatim, otherwise as
/// `Error: denied: <reason>`.
pub type ApproveFn = Arc<dyn Fn(&ToolCall, &Value) -> Result<(), String> + Send + Sync>;

const MAX_PARALLEL_READS: usize = 4;

/// Tool executor. The agent owns ordering, argument parsing and result settlement.
pub trait ToolExecutor {
    fn schemas(&self) -> Vec<ToolSchema>;
    fn has_tool(&self, name: &str) -> bool;
    fn execute<'a>(
        &'a self,
        call: &'a ToolCall,
        args: &'a Value,
        cancel: &'a CancellationToken,
    ) -> Pin<Box<dyn Future<Output = ToolOutcome> + 'a>>;

    /// Optional streaming variant for tools that produce live output (`shell`). The default
    /// ignores the sink and delegates to [`ToolExecutor::execute`].
    fn execute_with_output<'a>(
        &'a self,
        call: &'a ToolCall,
        args: &'a Value,
        cancel: &'a CancellationToken,
        _on_output: &'a mut dyn FnMut(&str),
    ) -> Pin<Box<dyn Future<Output = ToolOutcome> + 'a>> {
        self.execute(call, args, cancel)
    }

    /// Whether a tool mutates local state (approval / `/plan` read-only gate).
    fn is_mutating(&self, name: &str) -> bool {
        matches!(name, "edit" | "write" | "shell")
    }

    /// Whether a tool is read-only and safe to run concurrently with other read-only calls.
    fn is_read_only_parallel(&self, name: &str) -> bool {
        matches!(name, "read" | "search" | "glob")
    }

    /// Optional policy check run before plan-mode, approval, and execution. Returning `Err(message)`
    /// settles the call as an error result (`Error: <message>`) without asking for approval or
    /// running the tool.
    fn preflight(&self, _call: &ToolCall, _args: &Value) -> Result<(), String> {
        Ok(())
    }
}

/// Core loop configuration.
///
/// Runtime policy (`plan_mode`, approval callback) is set on [`Agent`] with
/// [`Agent::with_plan_mode`] / [`Agent::with_approval`], keeping this struct literal-compatible
/// with existing callers (for example the CLI and tests using `AgentConfig { max_turns, .. }`).
#[derive(Clone, Debug)]
pub struct AgentConfig {
    /// Hard turn limit (default 50).
    pub max_turns: usize,
    /// On `finish_reason: "length"` with tool calls, settle every call as an error result and allow the
    /// model a recovery turn. `content_filter` always stops. Defaults to true.
    pub recover_on_length: bool,
}

impl Default for AgentConfig {
    fn default() -> Self {
        Self {
            max_turns: 50,
            recover_on_length: true,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunOutcome {
    pub had_error: bool,
    pub aborted: bool,
    pub turns: usize,
}

pub struct Agent {
    system: Option<String>,
    config: AgentConfig,
    messages: Vec<Message>,
    plan_mode: bool,
    approve: Option<ApproveFn>,
}

impl Agent {
    pub fn new(system: Option<String>, config: AgentConfig) -> Self {
        Self {
            system,
            config,
            messages: Vec::new(),
            plan_mode: false,
            approve: None,
        }
    }

    /// Enable or disable `/plan` read-only mode (blocks mutating tools before approval/execution).
    pub fn with_plan_mode(mut self, plan_mode: bool) -> Self {
        self.plan_mode = plan_mode;
        self
    }

    pub fn set_plan_mode(&mut self, plan_mode: bool) {
        self.plan_mode = plan_mode;
    }

    pub fn plan_mode(&self) -> bool {
        self.plan_mode
    }

    /// Install an approval callback for mutating tools. `None` (default) auto-approves.
    pub fn with_approval(mut self, approve: ApproveFn) -> Self {
        self.approve = Some(approve);
        self
    }

    pub fn set_approval(&mut self, approve: Option<ApproveFn>) {
        self.approve = approve;
    }

    /// Convenience constructor for both policy knobs at once (defaults: off / auto-approve).
    pub fn with_policy(mut self, plan_mode: bool, approve: Option<ApproveFn>) -> Self {
        self.plan_mode = plan_mode;
        self.approve = approve;
        self
    }

    pub fn messages(&self) -> &[Message] {
        &self.messages
    }

    /// Replace the conversation history (used to hydrate a resumed session).
    pub fn set_messages(&mut self, messages: Vec<Message>) {
        self.messages = messages;
    }

    /// Builder variant of [`Agent::set_messages`].
    pub fn with_messages(mut self, messages: Vec<Message>) -> Self {
        self.messages = messages;
        self
    }

    pub fn system(&self) -> Option<&str> {
        self.system.as_deref()
    }

    pub fn config(&self) -> &AgentConfig {
        &self.config
    }

    /// Append a user turn, merging into an unanswered trailing user turn (strict chat templates
    /// reject two consecutive user messages).
    pub fn push_user(&mut self, text: &str) {
        if let Some(last) = self.messages.last_mut()
            && last.role == Role::User
        {
            let merged = match last.content.take() {
                Some(previous) if !previous.is_empty() => format!("{previous}\n\n{text}"),
                _ => text.to_string(),
            };
            last.content = Some(merged);
            return;
        }
        self.messages.push(Message::user(text));
    }

    fn request_messages(&self) -> Vec<Message> {
        let mut sent = Vec::with_capacity(self.messages.len() + 1);
        if let Some(system) = &self.system
            && !system.trim().is_empty()
        {
            sent.push(Message::system(system.clone()));
        }
        sent.extend(self.messages.iter().cloned());
        sent
    }

    /// Run one user prompt to completion. Never panics because of an event callback or a tool error;
    /// provider and tool failures become events and error tool results.
    pub async fn run<P: ChatProvider, T: ToolExecutor>(
        &mut self,
        prompt: &str,
        provider: &P,
        tools: &T,
        cancel: &CancellationToken,
        emit: &mut dyn FnMut(AgentEvent),
    ) -> RunOutcome {
        self.push_user(prompt);
        let mut had_error = false;
        let mut aborted = false;
        let mut turns = 0usize;

        'turns: loop {
            if turns >= self.config.max_turns {
                emit_event(
                    emit,
                    AgentEvent::Error {
                        message: format!(
                            "stopped after {} turns (maxTurns reached)",
                            self.config.max_turns
                        ),
                    },
                );
                had_error = true;
                break;
            }
            if cancel.is_cancelled() {
                aborted = true;
                break;
            }

            let request = ChatRequest {
                model: String::new(), // filled by the provider from its live config
                messages: self.request_messages(),
                tools: tools.schemas(),
            };

            let mut on_delta = |delta: StreamDelta| match delta {
                StreamDelta::Text(delta) => {
                    if !delta.is_empty() {
                        emit_event(emit, AgentEvent::Text { delta });
                    }
                }
                StreamDelta::Reasoning(delta) => {
                    if !delta.is_empty() {
                        emit_event(emit, AgentEvent::Reasoning { delta });
                    }
                }
            };

            let reply = match provider
                .complete_turn(&request, cancel, &mut on_delta)
                .await
            {
                Ok(reply) => reply,
                Err(ProviderError::Cancelled) => {
                    aborted = true;
                    break;
                }
                Err(ProviderError::Failed(message)) => {
                    if cancel.is_cancelled() {
                        aborted = true;
                    } else {
                        emit_event(emit, AgentEvent::Error { message });
                        had_error = true;
                    }
                    break;
                }
            };
            turns += 1;

            if cancel.is_cancelled() {
                aborted = true;
                break;
            }

            let calls = reply.message.tool_calls.clone().unwrap_or_default();
            let finish_reason = reply.finish_reason.clone();
            let cut_off = finish_reason
                .as_ref()
                .is_some_and(FinishReason::is_truncated);
            let blank = reply
                .message
                .content
                .as_deref()
                .map(|c| c.trim().is_empty())
                .unwrap_or(true);
            let empty = blank && calls.is_empty();

            if cut_off {
                let reason = finish_reason.as_ref().map(|r| r.as_str()).unwrap_or("");
                emit_event(
                    emit,
                    AgentEvent::Error {
                        message: format!(
                            "reply ended early: finish_reason \"{reason}\" (length limit or content filter)"
                        ),
                    },
                );
                had_error = true;
            } else if empty {
                emit_event(
                    emit,
                    AgentEvent::Error {
                        message: "empty reply from the model".to_string(),
                    },
                );
                had_error = true;
            }

            if !empty {
                let mut message = reply.message.clone();
                message.role = Role::Assistant;
                if blank {
                    message.content = None;
                }
                if calls.is_empty() {
                    message.tool_calls = None;
                } else {
                    message.tool_calls = Some(calls.clone());
                }
                self.messages.push(message);
            }

            if let Some(usage) = reply.usage.clone() {
                emit_event(emit, AgentEvent::Usage { usage });
            }

            if cut_off {
                // Issue #121: execute ZERO calls from a truncated assistant message, but settle every
                // call in order with an explicit error result so 1 tool call = 1 tool result holds.
                let is_content_filter = matches!(finish_reason, Some(FinishReason::ContentFilter));
                for call in &calls {
                    let result = truncated_tool_message(finish_reason.as_ref(), is_content_filter);
                    self.messages
                        .push(Message::tool(call.id.clone(), result.clone()));
                    emit_event(
                        emit,
                        AgentEvent::ToolEnd {
                            call: call.clone(),
                            result,
                            error: true,
                        },
                    );
                }
                if is_content_filter {
                    break 'turns;
                }
                if calls.is_empty() || !self.config.recover_on_length {
                    break 'turns;
                }
                if cancel.is_cancelled() {
                    aborted = true;
                    break 'turns;
                }
                // Length may recover on the next turn: the model sees the error results and re-issues.
                continue 'turns;
            }

            if empty || calls.is_empty() {
                break 'turns;
            }

            let mut call_index = 0usize;
            while call_index < calls.len() {
                if cancel.is_cancelled() {
                    let call = &calls[call_index];
                    let result = "aborted".to_string();
                    self.messages
                        .push(Message::tool(call.id.clone(), result.clone()));
                    emit_event(
                        emit,
                        AgentEvent::ToolEnd {
                            call: call.clone(),
                            result,
                            error: true,
                        },
                    );
                    call_index += 1;
                    continue;
                }

                let call = &calls[call_index];
                let args = match parse_tool_arguments(&call.function.arguments) {
                    Ok(args) => args,
                    Err(message) => {
                        settle_error(emit, &mut self.messages, call, message);
                        call_index += 1;
                        continue;
                    }
                };
                if !tools.has_tool(&call.function.name) {
                    settle_error(
                        emit,
                        &mut self.messages,
                        call,
                        format!("unknown tool: {}", call.function.name),
                    );
                    call_index += 1;
                    continue;
                }
                if let Err(message) = tools.preflight(call, &args) {
                    settle_error(emit, &mut self.messages, call, message);
                    call_index += 1;
                    continue;
                }
                let name = call.function.name.as_str();
                if self.plan_mode && tools.is_mutating(name) {
                    settle_error(
                        emit,
                        &mut self.messages,
                        call,
                        format!("denied: read-only /plan mode blocks mutating tool \"{name}\""),
                    );
                    call_index += 1;
                    continue;
                }
                if tools.is_mutating(name)
                    && let Some(approve) = &self.approve
                    && let Err(reason) = check_approval(approve, call, &args)
                {
                    let message = if reason.starts_with("denied") {
                        reason
                    } else {
                        format!("denied: {reason}")
                    };
                    settle_error(emit, &mut self.messages, call, message);
                    call_index += 1;
                    continue;
                }
                if cancel.is_cancelled() {
                    let result = "aborted".to_string();
                    self.messages
                        .push(Message::tool(call.id.clone(), result.clone()));
                    emit_event(
                        emit,
                        AgentEvent::ToolEnd {
                            call: call.clone(),
                            result,
                            error: true,
                        },
                    );
                    call_index += 1;
                    continue;
                }

                let parallel = tools.is_read_only_parallel(name) && !tools.is_mutating(name);
                if !parallel {
                    emit_event(emit, AgentEvent::ToolStart { call: call.clone() });
                    let call_id = call.id.clone();
                    let outcome = {
                        let mut on_output = |chunk: &str| {
                            emit_event(
                                emit,
                                AgentEvent::ToolOutput {
                                    call_id: call_id.clone(),
                                    chunk: chunk.to_string(),
                                },
                            );
                        };
                        tools
                            .execute_with_output(call, &args, cancel, &mut on_output)
                            .await
                    };
                    settle_outcome(emit, &mut self.messages, call, outcome);
                    call_index += 1;
                    continue;
                }

                // Collect the contiguous read-only run; parse/unknown errors or any other tool
                // act as barriers and are handled in submission order by the next iteration.
                let mut items: Vec<(&ToolCall, Value)> = vec![(call, args)];
                let mut next_index = call_index + 1;
                while next_index < calls.len() {
                    let candidate = &calls[next_index];
                    let candidate_name = candidate.function.name.as_str();
                    if !tools.has_tool(candidate_name)
                        || !tools.is_read_only_parallel(candidate_name)
                        || tools.is_mutating(candidate_name)
                    {
                        break;
                    }
                    let Ok(candidate_args) = parse_tool_arguments(&candidate.function.arguments)
                    else {
                        break;
                    };
                    items.push((candidate, candidate_args));
                    next_index += 1;
                }
                // Box arguments so their addresses stay stable while futures borrow them.
                let boxed: Vec<(&ToolCall, Box<Value>)> = items
                    .into_iter()
                    .map(|(call, args)| (call, Box::new(args)))
                    .collect();
                for (call, _) in &boxed {
                    emit_event(
                        emit,
                        AgentEvent::ToolStart {
                            call: (*call).clone(),
                        },
                    );
                }
                let futures = boxed
                    .iter()
                    .map(|(call, args)| tools.execute(call, args.as_ref(), cancel))
                    .collect::<Vec<_>>();
                let outcomes = join_parallel(futures, cancel, MAX_PARALLEL_READS).await;
                for ((call, _), outcome) in boxed.iter().zip(outcomes) {
                    match outcome {
                        Some(outcome) => {
                            settle_outcome(emit, &mut self.messages, call, outcome);
                        }
                        None => {
                            let result = "aborted".to_string();
                            self.messages
                                .push(Message::tool(call.id.clone(), result.clone()));
                            emit_event(
                                emit,
                                AgentEvent::ToolEnd {
                                    call: (*call).clone(),
                                    result,
                                    error: true,
                                },
                            );
                        }
                    }
                }
                call_index = next_index;
            }

            if cancel.is_cancelled() {
                aborted = true;
                break;
            }
            // Otherwise loop for the next model turn with the tool results appended.
        }

        debug_assert!(
            validate_pairing(&self.messages).is_ok(),
            "tool call/result invariant violated: {:?}",
            validate_pairing(&self.messages)
        );
        emit_event(emit, AgentEvent::End);

        RunOutcome {
            had_error,
            aborted,
            turns,
        }
    }
}

fn emit_event(emit: &mut dyn FnMut(AgentEvent), event: AgentEvent) {
    // A broken UI callback must never abort the agent loop.
    let _ = catch_unwind(AssertUnwindSafe(|| emit(event)));
}

fn truncated_tool_message(reason: Option<&FinishReason>, is_content_filter: bool) -> String {
    let wire = reason.map(|r| r.as_str()).unwrap_or("length");
    if is_content_filter {
        format!(
            "Error: tool call was not executed because the assistant response was blocked by the content filter (finish_reason \"{wire}\"). No tool side effects were run."
        )
    } else {
        format!(
            "Error: tool call was not executed because the assistant response hit the output limit and ended early (finish_reason \"{wire}\"); its arguments may be incomplete. Re-issue the tool call with complete arguments."
        )
    }
}

fn settle_error(
    emit: &mut dyn FnMut(AgentEvent),
    messages: &mut Vec<Message>,
    call: &ToolCall,
    message: String,
) {
    let result = format!("Error: {message}");
    messages.push(Message::tool(call.id.clone(), result.clone()));
    emit_event(
        emit,
        AgentEvent::ToolEnd {
            call: call.clone(),
            result,
            error: true,
        },
    );
}

fn settle_outcome(
    emit: &mut dyn FnMut(AgentEvent),
    messages: &mut Vec<Message>,
    call: &ToolCall,
    outcome: ToolOutcome,
) {
    let raw_result = if outcome.result.is_empty() {
        "(no output)".to_string()
    } else {
        outcome.result
    };
    let result = clip(&raw_result, MAX_RESULT);
    messages.push(Message::tool(call.id.clone(), result.clone()));
    emit_event(
        emit,
        AgentEvent::ToolEnd {
            call: call.clone(),
            result,
            error: outcome.is_error,
        },
    );
}

fn check_approval(approve: &ApproveFn, call: &ToolCall, args: &Value) -> Result<(), String> {
    match catch_unwind(AssertUnwindSafe(|| approve(call, args))) {
        Ok(Ok(())) => Ok(()),
        Ok(Err(reason)) => {
            let reason = reason.trim();
            if reason.is_empty() {
                Err("the user declined to run this tool".to_string())
            } else {
                Err(reason.to_string())
            }
        }
        Err(_) => Err("approval failed; the tool was not run".to_string()),
    }
}

/// Poll a bounded number of futures concurrently, preserving their submission-order result slots.
/// Returns `None` for futures dropped because the cancellation token fired.
async fn join_parallel<'a>(
    mut futures: Vec<Pin<Box<dyn Future<Output = ToolOutcome> + 'a>>>,
    cancel: &'a CancellationToken,
    max_concurrent: usize,
) -> Vec<Option<ToolOutcome>> {
    let total = futures.len();
    let mut results: Vec<Option<ToolOutcome>> = (0..total).map(|_| None).collect();
    let limit = max_concurrent.max(1).min(total);
    let mut active: Vec<usize> = (0..limit).collect();
    let mut next = limit;
    let mut completed = 0usize;
    let cancel_fut = cancel.cancelled();
    let mut cancel_fut = std::pin::pin!(cancel_fut);
    std::future::poll_fn(|cx| {
        if cancel_fut.as_mut().poll(cx).is_ready() {
            return Poll::Ready(());
        }
        let mut index = 0usize;
        while index < active.len() {
            let future_index = active[index];
            match futures[future_index].as_mut().poll(cx) {
                Poll::Ready(outcome) => {
                    results[future_index] = Some(outcome);
                    completed += 1;
                    if next < total {
                        active[index] = next;
                        next += 1;
                    } else {
                        active.remove(index);
                    }
                }
                Poll::Pending => index += 1,
            }
        }
        if completed == total {
            Poll::Ready(())
        } else {
            Poll::Pending
        }
    })
    .await;
    results
}

/// Parse tool arguments: empty/whitespace means `{}`; otherwise valid JSON object required.
pub fn parse_tool_arguments(raw: &str) -> Result<Value, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(serde_json::json!({}));
    }
    let value: Value =
        serde_json::from_str(trimmed).map_err(|err| format!("invalid JSON arguments: {err}"))?;
    if !value.is_object() {
        return Err("arguments must be a JSON object".to_string());
    }
    Ok(value)
}

/// Verify the exact 1 tool call = 1 tool result invariant for the full history.
pub fn validate_pairing(messages: &[Message]) -> Result<(), String> {
    let mut index = 0usize;
    while index < messages.len() {
        let message = &messages[index];
        match message.role {
            Role::Tool => {
                return Err(format!("unexpected tool result at message {index}"));
            }
            Role::Assistant => {
                let calls = message.tool_calls();
                if !calls.is_empty() {
                    for (offset, call) in calls.iter().enumerate() {
                        let tool_index = index + 1 + offset;
                        let Some(result) = messages.get(tool_index) else {
                            return Err(format!(
                                "missing tool result for call {} (expected at {tool_index})",
                                call.id
                            ));
                        };
                        if result.role != Role::Tool {
                            return Err(format!(
                                "expected tool result for call {} at {tool_index}",
                                call.id
                            ));
                        }
                        if result.tool_call_id.as_deref() != Some(call.id.as_str()) {
                            return Err(format!(
                                "tool result id mismatch at {tool_index}: expected {}, got {:?}",
                                call.id, result.tool_call_id
                            ));
                        }
                    }
                    index += 1 + calls.len();
                    continue;
                }
                index += 1;
            }
            Role::System | Role::User => index += 1,
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct FakeProvider {
        replies: Mutex<VecDeque<Result<ModelReply, ProviderError>>>,
        requests: Mutex<Vec<ChatRequest>>,
    }

    impl FakeProvider {
        fn new(replies: Vec<Result<ModelReply, ProviderError>>) -> Self {
            Self {
                replies: Mutex::new(replies.into()),
                requests: Mutex::new(Vec::new()),
            }
        }
    }

    impl ChatProvider for FakeProvider {
        fn complete_turn<'a>(
            &'a self,
            request: &'a ChatRequest,
            _cancel: &'a CancellationToken,
            on_delta: &'a mut dyn FnMut(StreamDelta),
        ) -> Pin<Box<dyn Future<Output = Result<ModelReply, ProviderError>> + 'a>> {
            Box::pin(async move {
                self.requests.lock().unwrap().push(request.clone());
                let reply = self
                    .replies
                    .lock()
                    .unwrap()
                    .pop_front()
                    .unwrap_or_else(|| {
                        Err(ProviderError::failed("no more scripted provider replies"))
                    })?;
                if let Some(content) = reply.message.content.as_deref()
                    && !content.is_empty()
                {
                    on_delta(StreamDelta::Text(content.to_string()));
                }
                Ok(reply)
            })
        }
    }

    struct FakeTools {
        calls: Mutex<Vec<(String, Value)>>,
        schemas: Vec<ToolSchema>,
    }

    impl FakeTools {
        fn new() -> Self {
            Self {
                calls: Mutex::new(Vec::new()),
                schemas: vec![ToolSchema {
                    name: "read".to_string(),
                    description: "Read a file".to_string(),
                    parameters: serde_json::json!({
                        "type": "object",
                        "properties": {"path": {"type": "string"}},
                        "required": ["path"]
                    }),
                }],
            }
        }

        fn call_count(&self) -> usize {
            self.calls.lock().unwrap().len()
        }
    }

    impl ToolExecutor for FakeTools {
        fn schemas(&self) -> Vec<ToolSchema> {
            self.schemas.clone()
        }

        fn has_tool(&self, name: &str) -> bool {
            self.schemas.iter().any(|s| s.name == name)
        }

        fn execute<'a>(
            &'a self,
            call: &'a ToolCall,
            args: &'a Value,
            _cancel: &'a CancellationToken,
        ) -> Pin<Box<dyn Future<Output = ToolOutcome> + 'a>> {
            Box::pin(async move {
                self.calls
                    .lock()
                    .unwrap()
                    .push((call.function.name.clone(), args.clone()));
                if call.function.name == "read" {
                    ToolOutcome::ok("file body")
                } else {
                    ToolOutcome::error(format!("unknown tool: {}", call.function.name))
                }
            })
        }
    }

    fn reply(
        content: Option<&str>,
        calls: Vec<ToolCall>,
        finish: FinishReason,
        usage: Option<Usage>,
    ) -> ModelReply {
        ModelReply {
            message: Message {
                role: Role::Assistant,
                content: content.map(str::to_string),
                tool_calls: if calls.is_empty() { None } else { Some(calls) },
                tool_call_id: None,
                reasoning_content: None,
                native_reasoning: None,
            },
            finish_reason: Some(finish),
            usage,
        }
    }

    fn usage() -> Usage {
        Usage {
            prompt_tokens: 10,
            completion_tokens: 5,
            total_tokens: Some(15),
            cached_tokens: None,
            cache_write_tokens: None,
        }
    }

    fn block_on<F: Future>(future: F) -> F::Output {
        use std::task::{Context, Poll};
        let waker = std::task::Waker::noop();
        let mut context = Context::from_waker(waker);
        let mut future = Box::pin(future);
        loop {
            match future.as_mut().poll(&mut context) {
                Poll::Ready(value) => return value,
                Poll::Pending => std::thread::yield_now(),
            }
        }
    }

    #[test]
    fn multi_turn_executes_tools_and_pairs_results() {
        block_on(async {
            let provider = FakeProvider::new(vec![
                Ok(reply(
                    Some("looking"),
                    vec![ToolCall::new("call_1", "read", r#"{"path":"a.txt"}"#)],
                    FinishReason::ToolCalls,
                    Some(usage()),
                )),
                Ok(reply(
                    Some("final answer"),
                    vec![],
                    FinishReason::Stop,
                    Some(usage()),
                )),
            ]);
            let tools = FakeTools::new();
            let cancel = CancellationToken::new();
            let mut agent = Agent::new(Some("system prompt".to_string()), AgentConfig::default());
            let mut events = Vec::new();
            let outcome = agent
                .run("hello", &provider, &tools, &cancel, &mut |e| events.push(e))
                .await;
            assert!(!outcome.had_error);
            assert!(!outcome.aborted);
            assert_eq!(outcome.turns, 2);
            assert_eq!(tools.call_count(), 1);
            assert!(validate_pairing(agent.messages()).is_ok());
            let requests = provider.requests.lock().unwrap();
            assert_eq!(requests.len(), 2);
            assert_eq!(requests[0].messages[0].role, Role::System);
            assert_eq!(requests[1].messages.last().unwrap().role, Role::Tool);
            assert_eq!(
                requests[1].messages.last().unwrap().tool_call_id.as_deref(),
                Some("call_1")
            );
            assert!(events.contains(&AgentEvent::ToolStart {
                call: ToolCall::new("call_1", "read", r#"{"path":"a.txt"}"#)
            }));
            assert!(
                events
                    .iter()
                    .any(|e| matches!(e, AgentEvent::Text { delta } if delta == "final answer"))
            );
            assert_eq!(
                events
                    .iter()
                    .filter(|e| matches!(e, AgentEvent::Usage { .. }))
                    .count(),
                2
            );
        });
    }

    #[test]
    fn max_turns_stops_and_settles_results() {
        block_on(async {
            let call = ToolCall::new("call", "read", r#"{"path":"a.txt"}"#);
            let provider = FakeProvider::new(vec![
                Ok(reply(
                    None,
                    vec![call.clone()],
                    FinishReason::ToolCalls,
                    None,
                )),
                Ok(reply(None, vec![call], FinishReason::ToolCalls, None)),
            ]);
            let tools = FakeTools::new();
            let cancel = CancellationToken::new();
            let mut agent = Agent::new(
                None,
                AgentConfig {
                    max_turns: 2,
                    recover_on_length: true,
                },
            );
            let mut events = Vec::new();
            let outcome = agent
                .run("hi", &provider, &tools, &cancel, &mut |e| events.push(e))
                .await;
            assert!(outcome.had_error);
            assert_eq!(outcome.turns, 2);
            assert_eq!(tools.call_count(), 2);
            assert!(events.iter().any(|e| matches!(
            e,
            AgentEvent::Error { message } if message == "stopped after 2 turns (maxTurns reached)"
        )));
            assert!(validate_pairing(agent.messages()).is_ok());
        });
    }

    #[test]
    fn length_with_tool_call_executes_zero_calls_and_recovers() {
        block_on(async {
            let call = ToolCall::new("call_len", "read", r#"{"path":"a.txt"}"#);
            let provider = FakeProvider::new(vec![
                Ok(reply(
                    Some("partial"),
                    vec![call.clone()],
                    FinishReason::Length,
                    None,
                )),
                Ok(reply(Some("recovered"), vec![], FinishReason::Stop, None)),
            ]);
            let tools = FakeTools::new();
            let cancel = CancellationToken::new();
            let mut agent = Agent::new(None, AgentConfig::default());
            let mut events = Vec::new();
            let outcome = agent
                .run("go", &provider, &tools, &cancel, &mut |e| events.push(e))
                .await;
            assert!(outcome.had_error);
            assert_eq!(outcome.turns, 2);
            assert_eq!(
                tools.call_count(),
                0,
                "no tool may execute on a truncated reply"
            );
            assert!(
                !events
                    .iter()
                    .any(|e| matches!(e, AgentEvent::ToolStart { .. })),
                "no tool_start may be emitted for a truncated reply"
            );
            let tool_ends: Vec<_> = events
                .iter()
                .filter_map(|e| match e {
                    AgentEvent::ToolEnd { result, error, .. } => Some((result.clone(), *error)),
                    _ => None,
                })
                .collect();
            assert_eq!(tool_ends.len(), 1);
            assert!(tool_ends[0].1);
            assert!(tool_ends[0].0.contains("finish_reason \"length\""));
            assert!(tool_ends[0].0.contains("Re-issue"));
            assert!(events.iter().any(|e| matches!(
                e,
                AgentEvent::Error { message } if message.contains("finish_reason \"length\"")
            )));
            // The recovery request carries the settled error tool result.
            let requests = provider.requests.lock().unwrap();
            assert_eq!(requests.len(), 2);
            let last = requests[1].messages.last().unwrap();
            assert_eq!(last.role, Role::Tool);
            assert_eq!(last.tool_call_id.as_deref(), Some("call_len"));
            assert!(last.content_text().contains("Re-issue"));
            assert!(validate_pairing(agent.messages()).is_ok());
        });
    }

    #[test]
    fn length_without_recovery_stops_cleanly_after_settling() {
        block_on(async {
            let provider = FakeProvider::new(vec![Ok(reply(
                None,
                vec![
                    ToolCall::new("c1", "read", "{}"),
                    ToolCall::new("c2", "read", "{}"),
                ],
                FinishReason::Length,
                None,
            ))]);
            let tools = FakeTools::new();
            let cancel = CancellationToken::new();
            let mut agent = Agent::new(
                None,
                AgentConfig {
                    max_turns: 50,
                    recover_on_length: false,
                },
            );
            let mut events = Vec::new();
            let outcome = agent
                .run("go", &provider, &tools, &cancel, &mut |e| events.push(e))
                .await;
            assert!(outcome.had_error);
            assert_eq!(outcome.turns, 1);
            assert_eq!(tools.call_count(), 0);
            assert_eq!(provider.requests.lock().unwrap().len(), 1);
            let ends = events
                .iter()
                .filter(|e| matches!(e, AgentEvent::ToolEnd { .. }))
                .count();
            assert_eq!(
                ends, 2,
                "every truncated call gets exactly one error result"
            );
            assert!(validate_pairing(agent.messages()).is_ok());
        });
    }

    #[test]
    fn content_filter_executes_zero_calls_and_always_stops() {
        block_on(async {
            let provider = FakeProvider::new(vec![Ok(reply(
                Some("blocked"),
                vec![ToolCall::new("c1", "read", "{}")],
                FinishReason::ContentFilter,
                None,
            ))]);
            let tools = FakeTools::new();
            let cancel = CancellationToken::new();
            let mut agent = Agent::new(None, AgentConfig::default());
            let mut events = Vec::new();
            let outcome = agent
                .run("go", &provider, &tools, &cancel, &mut |e| events.push(e))
                .await;
            assert!(outcome.had_error);
            assert_eq!(outcome.turns, 1);
            assert_eq!(tools.call_count(), 0);
            assert_eq!(provider.requests.lock().unwrap().len(), 1);
            assert!(events.iter().any(|e| matches!(
            e,
            AgentEvent::Error { message } if message.contains("finish_reason \"content_filter\"")
        )));
            assert_eq!(
                events
                    .iter()
                    .filter(|e| matches!(e, AgentEvent::ToolEnd { .. }))
                    .count(),
                1
            );
            assert!(validate_pairing(agent.messages()).is_ok());
        });
    }

    #[test]
    fn invalid_arguments_and_unknown_tool_are_settled_without_start() {
        block_on(async {
            let provider = FakeProvider::new(vec![
                Ok(reply(
                    None,
                    vec![
                        ToolCall::new("bad_json", "read", "{not json"),
                        ToolCall::new("bad_type", "read", "[1,2]"),
                        ToolCall::new("missing", "nope", "{}"),
                    ],
                    FinishReason::ToolCalls,
                    None,
                )),
                Ok(reply(Some("done"), vec![], FinishReason::Stop, None)),
            ]);
            let tools = FakeTools::new();
            let cancel = CancellationToken::new();
            let mut agent = Agent::new(None, AgentConfig::default());
            let mut events = Vec::new();
            let outcome = agent
                .run("go", &provider, &tools, &cancel, &mut |e| events.push(e))
                .await;
            assert!(!outcome.had_error);
            assert_eq!(tools.call_count(), 0);
            assert!(
                !events
                    .iter()
                    .any(|e| matches!(e, AgentEvent::ToolStart { .. }))
            );
            assert_eq!(
                events
                    .iter()
                    .filter(|e| matches!(e, AgentEvent::ToolEnd { error: true, .. }))
                    .count(),
                3
            );
            assert!(validate_pairing(agent.messages()).is_ok());
        });
    }

    #[test]
    fn cancelled_run_executes_no_tools_and_keeps_pairing() {
        block_on(async {
            let provider = FakeProvider::new(vec![Ok(reply(
                None,
                vec![ToolCall::new("c1", "read", "{}")],
                FinishReason::ToolCalls,
                None,
            ))]);
            let tools = FakeTools::new();
            let cancel = CancellationToken::new();
            cancel.cancel();
            let mut agent = Agent::new(None, AgentConfig::default());
            let outcome = agent
                .run("go", &provider, &tools, &cancel, &mut |_| {})
                .await;
            assert!(outcome.aborted);
            assert_eq!(outcome.turns, 0);
            assert_eq!(provider.requests.lock().unwrap().len(), 0);
            assert!(validate_pairing(agent.messages()).is_ok());
        });
    }

    #[test]
    fn tool_result_is_clipped_at_max_result() {
        block_on(async {
            struct BigTools;
            static BIG_CALLED: AtomicUsize = AtomicUsize::new(0);
            impl ToolExecutor for BigTools {
                fn schemas(&self) -> Vec<ToolSchema> {
                    vec![ToolSchema {
                        name: "read".into(),
                        description: "read".into(),
                        parameters: serde_json::json!({"type": "object"}),
                    }]
                }
                fn has_tool(&self, name: &str) -> bool {
                    name == "read"
                }
                fn execute<'a>(
                    &'a self,
                    _call: &'a ToolCall,
                    _args: &'a Value,
                    _cancel: &'a CancellationToken,
                ) -> Pin<Box<dyn Future<Output = ToolOutcome> + 'a>> {
                    BIG_CALLED.fetch_add(1, Ordering::SeqCst);
                    Box::pin(async move { ToolOutcome::ok("a".repeat(MAX_RESULT + 5000)) })
                }
            }
            let provider = FakeProvider::new(vec![
                Ok(reply(
                    None,
                    vec![ToolCall::new("c1", "read", "{}")],
                    FinishReason::ToolCalls,
                    None,
                )),
                Ok(reply(Some("ok"), vec![], FinishReason::Stop, None)),
            ]);
            let cancel = CancellationToken::new();
            let mut agent = Agent::new(None, AgentConfig::default());
            let mut events = Vec::new();
            let outcome = agent
                .run("go", &provider, &BigTools, &cancel, &mut |e| events.push(e))
                .await;
            assert!(!outcome.had_error);
            assert_eq!(BIG_CALLED.load(Ordering::SeqCst), 1);
            let tool_message = agent
                .messages()
                .iter()
                .find(|m| m.role == Role::Tool)
                .unwrap();
            assert!(tool_message.content_text().chars().count() <= MAX_RESULT);
            assert!(tool_message.content_text().contains("clipped"));
            assert!(events.iter().any(|e| matches!(
                e,
                AgentEvent::ToolEnd { result, .. } if result.chars().count() <= MAX_RESULT
            )));
        });
    }

    #[test]
    fn event_json_matches_print_ndjson_shape() {
        let call = ToolCall::new("call_1", "read", r#"{"path":"x.txt"}"#);
        let value = serde_json::to_value(AgentEvent::ToolStart { call }).unwrap();
        assert_eq!(value["type"], "tool_start");
        assert_eq!(value["call"]["type"], "function");
        assert_eq!(value["call"]["id"], "call_1");
        assert_eq!(value["call"]["function"]["name"], "read");
        let end = serde_json::to_value(AgentEvent::ToolEnd {
            call: ToolCall::new("c", "read", "{}"),
            result: "ok".into(),
            error: false,
        })
        .unwrap();
        assert_eq!(end["type"], "tool_end");
        assert_eq!(end["error"], false);
        let err = serde_json::to_value(AgentEvent::Error {
            message: "boom".into(),
        })
        .unwrap();
        assert_eq!(err["type"], "error");
        assert_eq!(err["message"], "boom");
        let output = serde_json::to_value(AgentEvent::ToolOutput {
            call_id: "call_1".into(),
            chunk: "live".into(),
        })
        .unwrap();
        assert_eq!(output["type"], "tool_output");
        assert_eq!(output["call_id"], "call_1");
        assert_eq!(output["chunk"], "live");
    }

    fn seven_schemas() -> Vec<ToolSchema> {
        ["read", "edit", "write", "shell", "search", "glob", "web"]
            .into_iter()
            .map(|name| ToolSchema {
                name: name.to_string(),
                description: name.to_string(),
                parameters: serde_json::json!({"type": "object"}),
            })
            .collect()
    }

    struct AllTools {
        executed: Mutex<Vec<String>>,
    }

    impl AllTools {
        fn new() -> Self {
            Self {
                executed: Mutex::new(Vec::new()),
            }
        }
    }

    impl ToolExecutor for AllTools {
        fn schemas(&self) -> Vec<ToolSchema> {
            seven_schemas()
        }
        fn has_tool(&self, name: &str) -> bool {
            seven_schemas().iter().any(|schema| schema.name == name)
        }
        fn execute<'a>(
            &'a self,
            call: &'a ToolCall,
            _args: &'a Value,
            _cancel: &'a CancellationToken,
        ) -> Pin<Box<dyn Future<Output = ToolOutcome> + 'a>> {
            Box::pin(async move {
                self.executed
                    .lock()
                    .unwrap()
                    .push(call.function.name.clone());
                ToolOutcome::ok(format!("ran {}", call.function.name))
            })
        }
    }

    #[test]
    fn tool_metadata_defaults() {
        let tools = FakeTools::new();
        for name in ["edit", "write", "shell"] {
            assert!(tools.is_mutating(name), "{name}");
            assert!(!tools.is_read_only_parallel(name), "{name}");
        }
        for name in ["read", "search", "glob"] {
            assert!(tools.is_read_only_parallel(name), "{name}");
            assert!(!tools.is_mutating(name), "{name}");
        }
        assert!(!tools.is_mutating("web"));
        assert!(!tools.is_read_only_parallel("web"));
    }

    #[test]
    fn plan_mode_blocks_mutating_tools_before_approval_and_execution() {
        block_on(async {
            let calls = vec![
                ToolCall::new("c_read", "read", r#"{"id":"0"}"#),
                ToolCall::new("c_edit", "edit", r#"{"path":"a.txt"}"#),
                ToolCall::new("c_write", "write", r#"{"path":"a.txt","content":"x"}"#),
                ToolCall::new("c_shell", "shell", r#"{"command":"echo hi"}"#),
            ];
            let provider = FakeProvider::new(vec![
                Ok(reply(None, calls, FinishReason::ToolCalls, None)),
                Ok(reply(Some("done"), vec![], FinishReason::Stop, None)),
            ]);
            let tools = AllTools::new();
            let approval_called = Arc::new(AtomicUsize::new(0));
            let approval_called_clone = Arc::clone(&approval_called);
            let agent = Agent::new(None, AgentConfig::default())
                .with_plan_mode(true)
                .with_approval(Arc::new(move |_call, _args| {
                    approval_called_clone.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                }));
            let mut agent = agent;
            let cancel = CancellationToken::new();
            let mut events = Vec::new();
            let outcome = agent
                .run("go", &provider, &tools, &cancel, &mut |e| events.push(e))
                .await;
            assert!(!outcome.had_error);
            assert!(validate_pairing(agent.messages()).is_ok());
            assert_eq!(*tools.executed.lock().unwrap(), vec!["read".to_string()]);
            assert_eq!(approval_called.load(Ordering::SeqCst), 0);
            assert!(
                !events
                    .iter()
                    .any(|e| matches!(e, AgentEvent::ToolStart { call } if call.id != "c_read")),
                "denied calls must not emit tool_start: {events:?}"
            );
            let ends: Vec<(&str, &str)> = events
                .iter()
                .filter_map(|e| match e {
                    AgentEvent::ToolEnd {
                        call,
                        result,
                        error,
                    } => Some((call.id.as_str(), if *error { result.as_str() } else { "" })),
                    _ => None,
                })
                .collect();
            assert_eq!(ends[0], ("c_read", ""));
            assert_eq!(
                ends[1],
                (
                    "c_edit",
                    "Error: denied: read-only /plan mode blocks mutating tool \"edit\""
                )
            );
            assert_eq!(
                ends[2],
                (
                    "c_write",
                    "Error: denied: read-only /plan mode blocks mutating tool \"write\""
                )
            );
            assert_eq!(
                ends[3],
                (
                    "c_shell",
                    "Error: denied: read-only /plan mode blocks mutating tool \"shell\""
                )
            );
        });
    }

    #[test]
    fn approval_callback_denies_without_running_the_tool() {
        block_on(async {
            let calls = vec![
                ToolCall::new("c_edit", "edit", r#"{"path":"a.txt"}"#),
                ToolCall::new("c_shell", "shell", r#"{"command":"echo hi"}"#),
            ];
            let provider = FakeProvider::new(vec![
                Ok(reply(None, calls, FinishReason::ToolCalls, None)),
                Ok(reply(Some("done"), vec![], FinishReason::Stop, None)),
            ]);
            let tools = AllTools::new();
            let mut agent =
                Agent::new(None, AgentConfig::default()).with_approval(Arc::new(|call, _args| {
                    if call.function.name == "shell" {
                        Err("no shell".to_string())
                    } else {
                        Ok(())
                    }
                }));
            let cancel = CancellationToken::new();
            let mut events = Vec::new();
            agent
                .run("go", &provider, &tools, &cancel, &mut |e| events.push(e))
                .await;
            assert_eq!(*tools.executed.lock().unwrap(), vec!["edit".to_string()]);
            assert!(events.iter().any(|e| matches!(
                e,
                AgentEvent::ToolEnd { call, result, error }
                    if call.id == "c_shell" && *error && result == "Error: denied: no shell"
            )));
            assert!(
                !events
                    .iter()
                    .any(|e| matches!(e, AgentEvent::ToolStart { call } if call.id == "c_shell"))
            );
            assert!(validate_pairing(agent.messages()).is_ok());
        });
    }

    #[test]
    fn approval_denial_prefixed_with_denied_is_kept_verbatim() {
        block_on(async {
            let calls = vec![ToolCall::new(
                "c_shell",
                "shell",
                r#"{"command":"echo hi"}"#,
            )];
            let provider = FakeProvider::new(vec![
                Ok(reply(None, calls, FinishReason::ToolCalls, None)),
                Ok(reply(Some("done"), vec![], FinishReason::Stop, None)),
            ]);
            let tools = AllTools::new();
            let mut agent =
                Agent::new(None, AgentConfig::default()).with_approval(Arc::new(|_call, _args| {
                    Err(
                        "denied (non-interactive mode; pass --yes to auto-approve dangerous tools)"
                            .to_string(),
                    )
                }));
            let cancel = CancellationToken::new();
            let mut events = Vec::new();
            agent
                .run("go", &provider, &tools, &cancel, &mut |e| events.push(e))
                .await;
            assert!(tools.executed.lock().unwrap().is_empty());
            assert!(events.iter().any(|e| matches!(
                e,
                AgentEvent::ToolEnd { call, result, error }
                    if call.id == "c_shell"
                        && *error
                        && result
                            == "Error: denied (non-interactive mode; pass --yes to auto-approve dangerous tools)"
            )));
        });
    }

    struct YieldN(usize);

    impl Future for YieldN {
        type Output = ();
        fn poll(mut self: Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<()> {
            if self.0 == 0 {
                std::task::Poll::Ready(())
            } else {
                self.0 -= 1;
                cx.waker().wake_by_ref();
                std::task::Poll::Pending
            }
        }
    }

    struct ActiveGuard<'a> {
        active: &'a AtomicUsize,
    }

    impl Drop for ActiveGuard<'_> {
        fn drop(&mut self) {
            self.active.fetch_sub(1, Ordering::SeqCst);
        }
    }

    struct SlowTools {
        active: AtomicUsize,
        max_active: AtomicUsize,
        started: Mutex<Vec<String>>,
        order: Mutex<Vec<String>>,
    }

    impl SlowTools {
        fn new() -> Self {
            Self {
                active: AtomicUsize::new(0),
                max_active: AtomicUsize::new(0),
                started: Mutex::new(Vec::new()),
                order: Mutex::new(Vec::new()),
            }
        }
    }

    impl ToolExecutor for SlowTools {
        fn schemas(&self) -> Vec<ToolSchema> {
            seven_schemas()
        }
        fn has_tool(&self, name: &str) -> bool {
            seven_schemas().iter().any(|schema| schema.name == name)
        }
        fn execute<'a>(
            &'a self,
            call: &'a ToolCall,
            args: &'a Value,
            _cancel: &'a CancellationToken,
        ) -> Pin<Box<dyn Future<Output = ToolOutcome> + 'a>> {
            let id = args
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let name = call.function.name.clone();
            Box::pin(async move {
                self.order.lock().unwrap().push(id.clone());
                let active = self.active.fetch_add(1, Ordering::SeqCst) + 1;
                let mut max = self.max_active.load(Ordering::SeqCst);
                while active > max {
                    match self.max_active.compare_exchange(
                        max,
                        active,
                        Ordering::SeqCst,
                        Ordering::SeqCst,
                    ) {
                        Ok(_) => break,
                        Err(current) => max = current,
                    }
                }
                self.started.lock().unwrap().push(id.clone());
                let _guard = ActiveGuard {
                    active: &self.active,
                };
                if name == "shell" {
                    return ToolOutcome::ok(format!("result-{id}"));
                }
                YieldN(3).await;
                ToolOutcome::ok(format!("result-{id}"))
            })
        }
    }

    #[test]
    fn parallel_read_only_calls_are_bounded_ordered_and_keep_barriers() {
        block_on(async {
            let read_calls: Vec<ToolCall> = (0..6)
                .map(|index| {
                    let name = ["read", "search", "glob"][index % 3];
                    ToolCall::new(format!("c{index}"), name, format!(r#"{{"id":"c{index}"}}"#))
                })
                .collect();
            let provider = FakeProvider::new(vec![
                Ok(reply(None, read_calls, FinishReason::ToolCalls, None)),
                Ok(reply(Some("done"), vec![], FinishReason::Stop, None)),
            ]);
            let tools = SlowTools::new();
            let cancel = CancellationToken::new();
            let mut agent = Agent::new(None, AgentConfig::default());
            let mut events = Vec::new();
            let outcome = agent
                .run("go", &provider, &tools, &cancel, &mut |e| events.push(e))
                .await;
            assert!(!outcome.had_error);
            assert!(validate_pairing(agent.messages()).is_ok());
            let max_active = tools.max_active.load(Ordering::SeqCst);
            assert!(
                (2..=4).contains(&max_active),
                "bounded parallel concurrency expected, got {max_active}"
            );
            let starts: Vec<&str> = events
                .iter()
                .filter_map(|event| match event {
                    AgentEvent::ToolStart { call } => Some(call.id.as_str()),
                    _ => None,
                })
                .collect();
            assert_eq!(starts, vec!["c0", "c1", "c2", "c3", "c4", "c5"]);
            let ends: Vec<(&str, &str)> = events
                .iter()
                .filter_map(|event| match event {
                    AgentEvent::ToolEnd {
                        call,
                        result,
                        error: _,
                    } => Some((call.id.as_str(), result.as_str())),
                    _ => None,
                })
                .collect();
            for (index, (id, result)) in ends.iter().enumerate() {
                assert_eq!(*id, format!("c{index}"));
                assert_eq!(*result, format!("result-c{index}"));
                assert!(
                    !events
                        .iter()
                        .any(|event| matches!(event, AgentEvent::ToolEnd { error: true, .. }))
                );
            }
            let tool_messages: Vec<&str> = agent
                .messages()
                .iter()
                .filter(|message| message.role == Role::Tool)
                .map(|message| message.tool_call_id.as_deref().unwrap_or(""))
                .collect();
            assert_eq!(tool_messages, vec!["c0", "c1", "c2", "c3", "c4", "c5"]);
            // Started order is submission order; with 6 calls and limit 4 the last two start
            // only after earlier slots free, but never out of order.
            assert_eq!(
                tools.started.lock().unwrap().as_slice(),
                &["c0", "c1", "c2", "c3", "c4", "c5"]
            );

            // Barrier: [read, shell, read] must execute the shell between the two reads.
            let barrier_tools = SlowTools::new();
            let barrier_calls = vec![
                ToolCall::new("b0", "read", r#"{"id":"b0"}"#),
                ToolCall::new("b1", "shell", r#"{"id":"b1"}"#),
                ToolCall::new("b2", "read", r#"{"id":"b2"}"#),
            ];
            let barrier_provider = FakeProvider::new(vec![
                Ok(reply(None, barrier_calls, FinishReason::ToolCalls, None)),
                Ok(reply(Some("done"), vec![], FinishReason::Stop, None)),
            ]);
            agent = Agent::new(None, AgentConfig::default());
            let outcome = agent
                .run(
                    "go",
                    &barrier_provider,
                    &barrier_tools,
                    &cancel,
                    &mut |_| {},
                )
                .await;
            assert!(!outcome.had_error);
            assert_eq!(*barrier_tools.order.lock().unwrap(), vec!["b0", "b1", "b2"]);
            assert_eq!(barrier_tools.max_active.load(Ordering::SeqCst), 1);
        });
    }

    #[test]
    fn parallel_cancellation_settles_unfinished_calls_as_aborted() {
        block_on(async {
            struct CancellingTools {
                executed: AtomicUsize,
            }
            impl ToolExecutor for CancellingTools {
                fn schemas(&self) -> Vec<ToolSchema> {
                    seven_schemas()
                }
                fn has_tool(&self, name: &str) -> bool {
                    name == "read" || name == "search"
                }
                fn execute<'a>(
                    &'a self,
                    _call: &'a ToolCall,
                    _args: &'a Value,
                    cancel: &'a CancellationToken,
                ) -> Pin<Box<dyn Future<Output = ToolOutcome> + 'a>> {
                    Box::pin(async move {
                        self.executed.fetch_add(1, Ordering::SeqCst);
                        cancel.cancel();
                        YieldN(10).await;
                        ToolOutcome::ok("never")
                    })
                }
            }
            let provider = FakeProvider::new(vec![Ok(reply(
                None,
                vec![
                    ToolCall::new("c0", "read", r#"{"id":"0"}"#),
                    ToolCall::new("c1", "search", r#"{"id":"1"}"#),
                ],
                FinishReason::ToolCalls,
                None,
            ))]);
            let tools = CancellingTools {
                executed: AtomicUsize::new(0),
            };
            let cancel = CancellationToken::new();
            let mut agent = Agent::new(None, AgentConfig::default());
            let mut events = Vec::new();
            let outcome = agent
                .run("go", &provider, &tools, &cancel, &mut |e| events.push(e))
                .await;
            assert!(outcome.aborted);
            assert!(validate_pairing(agent.messages()).is_ok());
            let results: Vec<String> = agent
                .messages()
                .iter()
                .filter(|message| message.role == Role::Tool)
                .map(|message| message.content_text().to_string())
                .collect();
            assert_eq!(results, vec!["aborted", "aborted"]);
            assert_eq!(
                events
                    .iter()
                    .filter(|event| matches!(event, AgentEvent::ToolEnd { error: true, .. }))
                    .count(),
                2
            );
        });
    }

    #[test]
    fn preflight_denial_settles_before_approval_and_execution() {
        block_on(async {
            struct PreflightShellTools {
                executed: AtomicUsize,
            }
            impl ToolExecutor for PreflightShellTools {
                fn schemas(&self) -> Vec<ToolSchema> {
                    seven_schemas()
                }
                fn has_tool(&self, name: &str) -> bool {
                    seven_schemas().iter().any(|schema| schema.name == name)
                }
                fn preflight(&self, call: &ToolCall, _args: &Value) -> Result<(), String> {
                    if call.function.name == "shell" {
                        Err("PRIVACY_BASH_BLOCKED: shell execution is blocked".to_string())
                    } else {
                        Ok(())
                    }
                }
                fn execute<'a>(
                    &'a self,
                    _call: &'a ToolCall,
                    _args: &'a Value,
                    _cancel: &'a CancellationToken,
                ) -> Pin<Box<dyn Future<Output = ToolOutcome> + 'a>> {
                    Box::pin(async move {
                        self.executed.fetch_add(1, Ordering::SeqCst);
                        ToolOutcome::ok("ran")
                    })
                }
            }
            let provider = FakeProvider::new(vec![
                Ok(reply(
                    None,
                    vec![ToolCall::new(
                        "c_shell",
                        "shell",
                        r#"{"command":"echo hi"}"#,
                    )],
                    FinishReason::ToolCalls,
                    None,
                )),
                Ok(reply(Some("done"), vec![], FinishReason::Stop, None)),
            ]);
            let tools = PreflightShellTools {
                executed: AtomicUsize::new(0),
            };
            let approval_called = Arc::new(AtomicUsize::new(0));
            let approval_clone = Arc::clone(&approval_called);
            let mut agent = Agent::new(None, AgentConfig::default()).with_approval(Arc::new(
                move |_call, _args| {
                    approval_clone.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                },
            ));
            let cancel = CancellationToken::new();
            let mut events = Vec::new();
            let outcome = agent
                .run("go", &provider, &tools, &cancel, &mut |e| events.push(e))
                .await;
            assert!(!outcome.had_error);
            assert_eq!(approval_called.load(Ordering::SeqCst), 0);
            assert_eq!(tools.executed.load(Ordering::SeqCst), 0);
            assert!(validate_pairing(agent.messages()).is_ok());
            let tool_result = agent
                .messages()
                .iter()
                .find(|message| message.role == Role::Tool)
                .unwrap()
                .content_text()
                .to_string();
            assert_eq!(
                tool_result,
                "Error: PRIVACY_BASH_BLOCKED: shell execution is blocked"
            );
            assert!(
                !events
                    .iter()
                    .any(|event| matches!(event, AgentEvent::ToolStart { .. }))
            );
        });
    }
}
