# Proposal: optional engineering tools and native components for XLR

**Status:** Draft for owner review. The [architecture](architecture.md) and [roadmap](roadmap.md) remain unchanged. Each implementation needs a separate plan under the [review workflow](review-workflow.md).

## Decision requested

Keep TypeScript on Bun as the agent core and **Bun and Git** as the default installation. Measure the core first. Prioritize search outside Git repositories and easier distribution before experimenting with semantic navigation. Neither priority depends on the Python pilot or a Rust binary.

## Where a second language helps

Most of the agent coordinates network requests, streaming, user input and tool calls. Moving that work to a different runtime would still leave the time spent waiting for a model or a subprocess. Bun already provides native operations such as globbing, and search uses `git grep`.

Two different needs justify experiments:

- **Access to engineering libraries.** Python has mature packages for robotics, control, numerical analysis and computer vision. An extension can use the environment an engineer already maintains, including version constraints specific to a ROS distribution.
- **Responsive code navigation.** Parsing a large workspace or ranking many results on the main thread can delay input and rendering. We have no measurements establishing a bottleneck in XLR today. Compare a worker, existing tools and a separate native process on the same workload before choosing a backend.

Every extra runtime adds packaging, debugging, compatibility and security work. A subprocess also adds startup and serialization costs. Each proposed component needs an owner, supported platforms, a way to disable it and evidence that its benefit covers those costs.

## Responsibilities

| Area | Proposed owner | Boundary |
| --- | --- | --- |
| Agent loop, providers, streaming, terminal and commands | TypeScript | Keep `agent.ts`, `provider.ts`, `adapters/`, `term.ts`, `ui.ts` and command dispatch in the core. Split modules only where a specific interface needs it. |
| Context, memory and sessions | TypeScript | Keep compaction decisions, ranking policy and persistence contracts in the core. Try `bun:sqlite` with FTS5 before funding a separate retrieval service. |
| Tool registration, trust, approvals and cancellation | TypeScript | Use `mcp.ts`, `trust.ts` and the existing tool lifecycle. The core decides whether it may invoke a tool. |
| Robotics and engineering analysis | Optional companion MCP server | Test interoperability with Python. Require a separate library-specific use case for adoption. |
| Semantic code navigation | TypeScript LSP client | Query an explicitly configured language server. Keep text search independent. |
| Device SDKs or ROS 2 integrations | C/C++ only where required | Evaluate an adapter for a specific SDK when requested. Device access needs its own authorization design. |

## 1. Establish the baseline and extension contract

Trace a request from `src/agent.ts` through `src/mcp.ts` and back to the terminal. Document which guarantees XLR already enforces and which the server must enforce. Reuse MCP over stdio for local tools. Keep diagnostics on stderr and protocol messages on stdout. Introduce a new transport only if measurements identify a specific limitation.

- Validate inputs and outputs against a versioned tool schema. Define limits for payload size, runtime and result size before implementation.
- Preserve project trust, approval prompts, `/plan` restrictions and protected paths. Treat server output as untrusted data. Every call ends with exactly one tool result, including cancellation, malformed responses and server exit.
- A trusted local server can act with its process permissions. MCP and a read-only tool description do not isolate a process. Review the server executable, environment, working directory and file access separately. Never forward provider credentials to the pilot.
- Record a core-only baseline on Linux, macOS and Windows. Check startup, search, terminal responsiveness and memory with optional tools disabled. Use local fixtures and a fake provider to separate model latency from local work.

### First user-facing priorities after measurement

1. **Search outside Git repositories.** In `src/tools/search.ts`, keep `git grep` for repositories and evaluate a bounded TypeScript/Bun file scan for directories confirmed to be outside Git. Do not interpret permission errors or arbitrary Git failures as permission to scan more files. Test matching, exclusions, protected paths, symlink escapes, cancellation and result limits on an unpacked source archive.
2. **Simpler distribution.** Trial `bun build --compile` as an optional artifact alongside the source install. Compare clean-machine setup steps, startup time and artifact size on each supported OS. Verify config discovery, exclusion of the target project's `.env`, Git integration and upgrade/removal. Document remaining prerequisites; compiling the CLI does not bundle Git.

## 2. Pilot: verify the cross-language MCP contract

**Scope:** `inspect_urdf` tests interoperability only. Parsing XML and traversing a graph are straightforward in TypeScript and do not justify adding Python. A production Python tool would need a separate case, such as expanding ROS `xacro` files with the upstream library, including a new review of include and file access.

**Location:** publish the optional Python MCP server from a separate companion repository, not a directory or submodule of `xlr`. The companion owns Python dependencies, tooling, CI and releases. Core CI uses a TypeScript MCP test double and shared protocol examples, with no Python installation, companion checkout or change to core repository policy.

URDF (Unified Robot Description Format) describes robot links and the joints that connect them. A small, offline checker gives us known answers and needs no robot, simulator or ROS installation.

**Example:** a joint named `elbow` refers to a child link `forearm` that was never declared. The proposed `inspect_urdf` tool should return a finding the agent can explain directly:

```json
{
  "schemaVersion": 1,
  "valid": false,
  "findings": [
    { "code": "unknown_child_link", "joint": "elbow", "link": "forearm" }
  ]
}
```

Proposed flow:

1. The user installs the extension in an isolated Python environment and explicitly configures its MCP command. Document installation, version support, removal and recovery from a missing interpreter.
2. XLR reads a permitted workspace file through its existing file checks and passes bounded XML text to the tool. Reject truncated input. The server accepts no file paths or URLs and never resolves external entities, mesh files, includes or macros.
3. The server checks duplicate link names, missing joint endpoints, cycles and disconnected links. Return deterministic findings for invalid models. Distinguish malformed XML, unsupported input and process failure from a valid model with no findings.
4. XLR reports the affected names and suggests a fix. The pilot performs no writes, network requests, device I/O, firmware operations or motion commands.

Test a valid chain, broken `elbow`, duplicate links, a cycle, disconnected components, malformed and oversized XML, unavailable Python, denied approval, timeout, cancellation and reconnect. Compare results with expected findings and record setup effort. If the pilot is too costly to maintain, remove its configuration and keep the fixtures for evaluating alternatives.

## 3. Evaluate semantic code navigation

Use a concrete question: **where is the left motor PID controller defined, and which files call it?** Record expected definitions and calls in a C++ fixture with overloads, macros, includes, misleading comments and a renamed file. Pin the compilation database. A syntax tree alone cannot reliably resolve which overload a call selects.

Start with `git grep` and file reads. The first candidate is a pure TypeScript client for the Language Server Protocol (LSP), using an engineer's existing `clangd` for C++ or `pyright` for Python. Compare definition and reference requests against the baseline, distinguishing calls from other references. Never auto-install or silently launch a server. Require explicit configuration, workspace trust and approval; refuse launch if required access restrictions cannot be enforced.

| Question | Evidence to collect |
| --- | --- |
| Does it find the right code? | Missed and spurious results, stale hits after edits, renames and deletes, and bytes sent to the model for equivalent answers. |
| Does it keep the terminal responsive? | Cold startup and index time, warm query p50/p95, input delay during indexing, CPU, peak resident memory across processes and on-disk cache size. |
| What cost does LSP add? | Compare text search alone with search plus LSP, including process startup, IPC and serialization. |

Pin the fixture revision, machine, tool versions, cache state and repetitions. Agree on correctness requirements, resource budgets and a meaningful improvement **before** measuring. Publish raw results and the command to reproduce them. A fast query that misses references is a failed comparison.

Test cancellation and process failure. If no server is available, offer separately authorized text search and label matches as non-semantic. Apply workspace and protected-file rules to results, indexes and caches.

Stop if `git grep` plus LSP meets the targets. Consider a Rust binary only after both user-facing priorities above and only for a measured bottleneck that remains after testing a simpler TypeScript alternative, such as moving result ranking to a Bun worker. Benchmark that specific operation, not a replacement for compiler semantics.

## 4. Revisit native process management only for a specific gap

Collect a reproducible issue in process cleanup, PTY handling, resource limits or OS isolation first. Compare the existing Bun implementation with platform facilities. For isolation, document the OS enforcement mechanism, threat model and failure behavior on each supported platform.

Keep trust and approval decisions in TypeScript. If a required protection cannot be enforced, refuse the operation. Falling back to a less restricted process would violate the user's authorization. A native implementation requires separate security review and platform tests.

## Review decisions and rollout

| Stage | Decision needed to advance | Safe stopping point |
| --- | --- | --- |
| Core | Are the existing MCP controls and benchmark fixtures sufficient? | Keep the baseline and close any contract gaps separately. |
| Non-Git search | Can users search an unpacked directory within existing access and resource limits? | Keep repository search unchanged. |
| Distribution | Does the compiled artifact simplify setup without changing config or trust behavior? | Retain source installation. |
| Python contract (independent) | Does the companion satisfy schema, approval, failure and cancellation expectations? | Keep fixtures; no commitment to ship Python. |
| Semantic navigation | Does the TypeScript LSP client improve correctness within budget? | Keep text search, optionally with LSP. No Rust without a measured residual bottleneck. |
| Native runtime | Is there a documented platform requirement and a reviewed enforcement design? | Defer without changing existing permissions. |

Record adoption, deferral or rejection for each stage with supporting evidence. Only approved components should enter the roadmap. Keep testing the core without Python, Rust, ROS or a compiler, and run extension-specific checks separately on their declared platforms.
