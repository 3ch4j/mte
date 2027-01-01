//! Streaming providers for `chat-completions`, `responses`, `anthropic` and `gemini` with bounded
//! SSE parsing, shared retries, credential redaction and protocol-scoped native reasoning replay.

pub mod anthropic;
pub mod chat_completions;
pub mod dispatch;
pub mod gemini;
pub mod redact;
pub mod responses;
pub mod retry;
pub mod sse;
mod transport;

const MISSING_MODEL: &str = "No model selected. Set MODEL in the config file, set model in the active provider profile, or pass --model <name>.";

pub use anthropic::{AnthropicProvider, anthropic_messages_url};
pub use chat_completions::{
    ChatCompletionsProvider, MAX_SSE_LINE_BYTES, MAX_TOKENS, ProviderConfig, build_body,
    build_request_headers, completions_url, effective_auth_scheme,
};
pub use dispatch::UnifiedProvider;
pub use gemini::{GeminiProvider, gemini_stream_url, sanitize_gemini_schema};
pub use redact::{
    Redactor, is_sensitive_query_param, sanitize_terminal_controls, sanitize_url_for_error,
    sanitize_urls_in_text, url_secrets_of,
};
pub use responses::{ResponsesProvider, responses_url};
pub use retry::{
    RETRYABLE_STATUSES, is_retryable_status, parse_retry_after_ms, parse_retry_after_ms_at,
    retry_delay_ms, retry_delay_ms_with_random,
};
pub use sse::{SseError, SseEventAccumulator, SseLineDecoder};
