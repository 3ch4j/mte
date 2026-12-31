# Issue #73 — Remove a startup timing race from the MCP tests

Coordinator sign-off: approved for implementation.

## Scope and contract
- Replace the 400 ms vs 760 ms MCP parallel-init comparison with an observable synchronization point in the fake servers. Both must receive `initialize` before either receives permission to answer; both must connect once the test releases them. A serialized initializer must fail. Use a bounded watchdog only to prevent test hangs and always release/clean up on failure.
- Audit the specific broad ceilings in `test/web.test.ts` and `test/tools.test.ts`. Preserve performance or process-lifecycle regression coverage; retain a limit if it provides broad headroom and measures a real contract, with rationale. Do not change production MCP, network, or tool code, test levels, runner timeouts globally, or skip policy.

## Verification
Run the MCP suite and relevant web/tools tests if modified. Independently validate that the new assertion rejects serialized initialization and that fixture resources are cleaned up. Merge only after the complete `docs/review-workflow.md` evidence gate for the exact PR head.
