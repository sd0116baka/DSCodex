# Function-only Responses gateways

This optional adapter keeps the existing DeepSeek Flash picker entry and routes its requests to a configured HTTPS Responses endpoint. The standard DeepSeek route stays active until you configure a gateway. GPT traffic keeps its existing route and OAuth headers.

## Setup

Use this fork's source checkout with the dependencies installed. For a fresh install, follow the README and substitute the gateway command for the native DeepSeek key step. For an existing installation, use the checkout that runs your router.

```sh
node src/cli.mjs gateway set https://example.org/v1 MODEL_ID
node src/cli.mjs gateway status
```

Use the gateway's actual model ID. The router appends `/responses`. Enter the gateway key at the hidden prompt or supply `DSCODEX_GATEWAY_KEY` only to the setup command. Configuration and credentials live in `$CODEX_HOME/dscodex/function-gateway.json` (default home `~/.codex`). The file uses owner-only permissions on Unix and the existing DPAPI mechanism on Windows. The native DeepSeek key, including any key from the environment, stays separate.

Restart the router after changes. A managed installation can run `node src/cli.mjs autostart enable` again. A manual installation can use `node src/cli.mjs stop && node src/cli.mjs start`. Run `node src/cli.mjs doctor` and start a fresh chat. Use `node src/cli.mjs gateway clear` and restart to return to the native DeepSeek route. Clearing the gateway deletes its stored key. The ordinary `key` commands manage the native key only.

## Scope

- The gateway receives DeepSeek chat history, tool definitions and outputs, and attachments. Only use a trusted endpoint. Switching from GPT within a thread can send earlier messages to that endpoint.
- The gateway must support Responses function calls and their matching outputs. Chat Completions alone is insufficient.
- Custom tools such as `apply_patch` use a JSON string argument. The router restores the raw input before Codex executes it. Client-side `tool_search` results are exposed as functions on later requests. Namespaced tools receive stable aliases and return to their original namespace. Codex retains tool execution and approvals.
- Streaming responses decode a complete custom argument before forwarding its input. Native GPT requests and direct DeepSeek requests skip the adapter.
- Server-side search, image generation and other hosted tools are not emulated. Model-specific features such as image input, maximum context and reasoning levels depend on the gateway. The model picker still uses the Flash template.
