//! Turn loop, exact tool-call/tool-result invariant, and the Issue #121 truncation contract.

use std::future::Future;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::pin::Pin;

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

/// Sequential tool executor. The agent owns ordering, argument parsing and result settlement.
pub trait ToolExecutor {
    fn schemas(&self) -> Vec<ToolSchema>;
    fn has_tool(&self, name: &str) -> bool;
    fn execute<'a>(
        &'a self,
        call: &'a ToolCall,
        args: &'a Value,
        cancel: &'a CancellationToken,
    ) -> Pin<Box<dyn Future<Output = ToolOutcome> + 'a>>;
}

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
}

impl Agent {
    pub fn new(system: Option<String>, config: AgentConfig) -> Self {
        Self {
            system,
            config,
            messages: Vec::new(),
        }
    }

    pub fn messages(&self) -> &[Message] {
        &self.messages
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
        if let Some(last) = self.messages.last_mut() {
            if last.role == Role::User {
                let merged = match last.content.take() {
                    Some(previous) if !previous.is_empty() => format!("{previous}\n\n{text}"),
                    _ => text.to_string(),
                };
                last.content = Some(merged);
                return;
            }
        }
        self.messages.push(Message::user(text));
    }

    fn request_messages(&self) -> Vec<Message> {
        let mut sent = Vec::with_capacity(self.messages.len() + 1);
        if let Some(system) = &self.system {
            if !system.trim().is_empty() {
                sent.push(Message::system(system.clone()));
            }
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
            drop(on_delta);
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

            for call in &calls {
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
                    continue;
                }

                let args = match parse_tool_arguments(&call.function.arguments) {
                    Ok(args) => args,
                    Err(message) => {
                        settle_error(emit, &mut self.messages, call, message);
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
                    continue;
                }

                emit_event(emit, AgentEvent::ToolStart { call: call.clone() });
                let outcome = tools.execute(call, &args, cancel).await;
                let raw_result = if outcome.result.is_empty() {
                    "(no output)".to_string()
                } else {
                    outcome.result
                };
                let result = clip(&raw_result, MAX_RESULT);
                self.messages
                    .push(Message::tool(call.id.clone(), result.clone()));
                emit_event(
                    emit,
                    AgentEvent::ToolEnd {
                        call: call.clone(),
                        result,
                        error: outcome.is_error,
                    },
                );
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
                if let Some(content) = reply.message.content.as_deref() {
                    if !content.is_empty() {
                        on_delta(StreamDelta::Text(content.to_string()));
                    }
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
    }
}
