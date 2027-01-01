//! XLR core domain types, clipping, prompt builder and turn loop.
//!
//! This crate has zero HTTP, filesystem, terminal or process dependencies.

pub mod agent;
pub mod clip;
pub mod prompt;
pub mod types;

pub use agent::{
    Agent, AgentConfig, AgentEvent, ApproveFn, ChatProvider, RunOutcome, ToolExecutor, ToolOutcome,
    parse_tool_arguments, validate_pairing,
};
pub use clip::{MAX_RESULT, clip, clip_with_tail_status};
pub use prompt::{FIXED_SYSTEM_PROMPT, SystemPromptContext, build_system_prompt};
pub use types::{
    ChatRequest, FinishReason, FunctionCall, Message, ModelReply, Protocol, ProviderError, Role,
    StreamDelta, ToolCall, ToolResult, ToolSchema, Usage,
};
