//! Protocol dispatch for all four streaming provider protocols.
//!
//! Dispatches strictly from `ProviderConfig.protocol` and never inspects model names. Existing
//! `ChatCompletionsProvider` callers stay untouched; `UnifiedProvider` is additive.

use std::future::Future;
use std::pin::Pin;

use tokio_util::sync::CancellationToken;
use xlr_core::{ChatProvider, ChatRequest, ModelReply, Protocol, ProviderError, StreamDelta};

use crate::anthropic::AnthropicProvider;
use crate::chat_completions::{ChatCompletionsProvider, ProviderConfig};
use crate::gemini::GeminiProvider;
use crate::responses::ResponsesProvider;

enum UnifiedInner {
    ChatCompletions(ChatCompletionsProvider),
    Responses(ResponsesProvider),
    Anthropic(AnthropicProvider),
    Gemini(GeminiProvider),
}

/// Provider that selects the wire protocol from `ProviderConfig.protocol` only.
pub struct UnifiedProvider {
    config: ProviderConfig,
    inner: UnifiedInner,
}

impl UnifiedProvider {
    pub fn new(config: ProviderConfig) -> Result<Self, ProviderError> {
        let inner = match config.protocol {
            Protocol::ChatCompletions => {
                UnifiedInner::ChatCompletions(ChatCompletionsProvider::new(config.clone())?)
            }
            Protocol::Responses => UnifiedInner::Responses(ResponsesProvider::new(config.clone())?),
            Protocol::Anthropic => UnifiedInner::Anthropic(AnthropicProvider::new(config.clone())?),
            Protocol::Gemini => UnifiedInner::Gemini(GeminiProvider::new(config.clone())?),
        };
        Ok(Self { config, inner })
    }

    pub fn config(&self) -> &ProviderConfig {
        &self.config
    }
}

impl ChatProvider for UnifiedProvider {
    fn complete_turn<'a>(
        &'a self,
        request: &'a ChatRequest,
        cancel: &'a CancellationToken,
        on_delta: &'a mut dyn FnMut(StreamDelta),
    ) -> Pin<Box<dyn Future<Output = Result<ModelReply, ProviderError>> + 'a>> {
        match &self.inner {
            UnifiedInner::ChatCompletions(provider) => {
                provider.complete_turn(request, cancel, on_delta)
            }
            UnifiedInner::Responses(provider) => provider.complete_turn(request, cancel, on_delta),
            UnifiedInner::Anthropic(provider) => provider.complete_turn(request, cancel, on_delta),
            UnifiedInner::Gemini(provider) => provider.complete_turn(request, cancel, on_delta),
        }
    }
}
