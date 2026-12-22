# Security Policy

## Supported versions

| Version | Supported |
|---|---|
| 0.1.x | Yes |

## Reporting a vulnerability

Please use GitHub's private vulnerability reporting / Security Advisory for this repository. Do not publish API keys, private prompts, generated private media, local file paths containing usernames, or full host logs in a public issue.

Include the affected version, a minimal synthetic reproduction, impact, and suggested mitigation if known.

## Security model in one page

- The plugin runs inside WhaleLife's plugin process with the user's OS privileges. It is not a sandbox.
- Console routes inherit WhaleLife authentication and local admin proxying. The plugin does not open another listening port.
- `generate` is registered as `danger: "ask"`; safe tools only read plugin metadata or ComfyUI status/task outputs.
- API keys are write-only from the UI and redacted from tools/logs. They are stored in local `data/config.json`, not encrypted at rest.
- Workflows/skills are data. The Node plugin never executes imported JavaScript, Python, shell commands from a skill, or custom ComfyUI nodes. ComfyUI itself will execute imported workflow nodes in its own process, so only import workflows and skills you trust.
- Remote ComfyUI sees prompts, workflow JSON and its API key. Use HTTPS and a trusted endpoint.
- Local process shutdown is ownership-based and identity-checked. See [docs/安全自查.md](docs/安全自查.md) for limitations.

