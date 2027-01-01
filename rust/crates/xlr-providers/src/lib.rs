//! Chat-completions streaming provider with bounded SSE parsing, retries and credential redaction.

pub mod chat_completions;
pub mod redact;
pub mod retry;
pub mod sse;

pub use chat_completions::{
    ChatCompletionsProvider, MAX_SSE_LINE_BYTES, MAX_TOKENS, ProviderConfig, build_body,
    build_request_headers, completions_url, effective_auth_scheme,
};
pub use redact::{
    Redactor, is_sensitive_query_param, sanitize_terminal_controls, sanitize_url_for_error,
    sanitize_urls_in_text, url_secrets_of,
};
pub use retry::{
    RETRYABLE_STATUSES, is_retryable_status, parse_retry_after_ms, parse_retry_after_ms_at,
    retry_delay_ms, retry_delay_ms_with_random,
};
pub use sse::{SseError, SseEventAccumulator, SseLineDecoder};
