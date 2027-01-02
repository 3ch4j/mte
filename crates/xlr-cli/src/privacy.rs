//! Destination-bound provider disclosure gate for the CLI.

use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use tokio_util::sync::CancellationToken;
use xlr_core::{ChatProvider, ChatRequest, ModelReply, ProviderError, StreamDelta};
use xlr_runtime::{DestinationFingerprint, PrivacySessionState, SendPurpose};

/// Wraps a `ChatProvider` so every turn is checked against the session's destination-bound
/// disclosure policy before the inner provider can issue any HTTP request.
pub struct PrivacyProvider<P> {
    inner: P,
    privacy: Arc<Mutex<PrivacySessionState>>,
    destination: Option<DestinationFingerprint>,
}

impl<P> PrivacyProvider<P> {
    pub fn new(
        inner: P,
        privacy: Arc<Mutex<PrivacySessionState>>,
        destination: Option<DestinationFingerprint>,
    ) -> Self {
        Self {
            inner,
            privacy,
            destination,
        }
    }
}

impl<P: ChatProvider> ChatProvider for PrivacyProvider<P> {
    fn complete_turn<'a>(
        &'a self,
        request: &'a ChatRequest,
        cancel: &'a CancellationToken,
        on_delta: &'a mut dyn FnMut(StreamDelta),
    ) -> Pin<Box<dyn Future<Output = Result<ModelReply, ProviderError>> + 'a>> {
        Box::pin(async move {
            let check = {
                let mut state = self
                    .privacy
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                state.check_before_send(self.destination.as_ref(), SendPurpose::Turn)
            };
            if let Err(denial) = check {
                return Err(ProviderError::failed(denial.to_string()));
            }
            self.inner.complete_turn(request, cancel, on_delta).await
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use xlr_core::{Message, Role};
    use xlr_runtime::{DestinationFingerprint, PrivacyPolicy, compute_destination_fingerprint};

    struct CountingProvider {
        calls: AtomicUsize,
    }

    impl CountingProvider {
        fn new() -> Self {
            Self {
                calls: AtomicUsize::new(0),
            }
        }
    }

    impl ChatProvider for CountingProvider {
        fn complete_turn<'a>(
            &'a self,
            _request: &'a ChatRequest,
            _cancel: &'a CancellationToken,
            _on_delta: &'a mut dyn FnMut(StreamDelta),
        ) -> Pin<Box<dyn Future<Output = Result<ModelReply, ProviderError>> + 'a>> {
            Box::pin(async move {
                self.calls.fetch_add(1, Ordering::SeqCst);
                Ok(ModelReply {
                    message: Message {
                        role: Role::Assistant,
                        content: Some("ok".to_string()),
                        tool_calls: None,
                        tool_call_id: None,
                        reasoning_content: None,
                        native_reasoning: None,
                    },
                    finish_reason: None,
                    usage: None,
                })
            })
        }
    }

    fn dest(model: &str) -> DestinationFingerprint {
        compute_destination_fingerprint(
            "https://api.example.com/v1",
            "chat-completions",
            model,
            None,
        )
        .unwrap()
    }

    async fn call(
        provider: &PrivacyProvider<CountingProvider>,
    ) -> Result<ModelReply, ProviderError> {
        let request = ChatRequest {
            model: String::new(),
            messages: Vec::new(),
            tools: Vec::new(),
        };
        let cancel = CancellationToken::new();
        let mut on_delta = |_delta: StreamDelta| {};
        provider
            .complete_turn(&request, &cancel, &mut on_delta)
            .await
    }

    #[tokio::test]
    async fn provider_checks_disclosure_before_inner_call() {
        let dir = tempfile::tempdir().unwrap();
        let policy = PrivacyPolicy {
            privacy_mode: true,
            ..PrivacyPolicy::default()
        };
        // Privacy mode without taint still requires a known destination.
        let privacy = Arc::new(Mutex::new(PrivacySessionState::new(
            dir.path(),
            policy.clone(),
            &[],
        )));
        let inner_privacy = privacy.clone();
        let provider = PrivacyProvider::new(CountingProvider::new(), privacy, None);
        let err = call(&provider).await.unwrap_err();
        assert!(
            err.to_string().contains("PRIVACY_DESTINATION_UNKNOWN"),
            "{err}"
        );
        assert_eq!(provider.inner.calls.load(Ordering::SeqCst), 0);

        // Tainted session without a disclosure grant is denied before any HTTP call.
        {
            let mut state = inner_privacy
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state.grant_processing();
            state.freeze_persistence_before_restricted();
        }
        let dest_a = dest("model-a");
        let provider = PrivacyProvider::new(
            CountingProvider::new(),
            inner_privacy.clone(),
            Some(dest_a.clone()),
        );
        let err = call(&provider).await.unwrap_err();
        assert!(
            err.to_string().contains("PRIVACY_DISCLOSURE_DENIED"),
            "{err}"
        );
        assert_eq!(provider.inner.calls.load(Ordering::SeqCst), 0);

        // Mismatched destination is denied before any HTTP call.
        inner_privacy
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .grant_disclosure(&dest_a);
        let dest_b = dest("model-b");
        let provider =
            PrivacyProvider::new(CountingProvider::new(), inner_privacy.clone(), Some(dest_b));
        let err = call(&provider).await.unwrap_err();
        assert!(
            err.to_string().contains("PRIVACY_DESTINATION_MISMATCH"),
            "{err}"
        );
        assert_eq!(provider.inner.calls.load(Ordering::SeqCst), 0);

        // The exact bound destination is allowed through.
        let provider =
            PrivacyProvider::new(CountingProvider::new(), inner_privacy.clone(), Some(dest_a));
        let reply = call(&provider).await.unwrap();
        assert_eq!(reply.message.content.as_deref(), Some("ok"));
        assert_eq!(provider.inner.calls.load(Ordering::SeqCst), 1);
    }
}
