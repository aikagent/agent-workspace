# Changelog

## v0.1.0 — 2026-11-27

### Choose your subagent router (#5)
If you already route subagent models with an omp extension of your own, project agents no longer run two routers at once.

- `routing.router: workspace` (default): project agents use the workspace router; yours is switched off for project agents only. Your Main session and the rest of your omp setup are untouched.
- `routing.router: own`: project agents use your router; the workspace still writes the fallback chains for the agent's own session.
- The wizard spots an existing router (ambient extensions and npm plugins using `before_subagent_spawn`) and asks which one to use.
- `./setup routing router workspace|own [--own <name>…]`, `./setup routing show`, and `./setup verify` checks.

**Upgrade:** `git pull`, then `./setup routing router workspace` (or `own`) and restart your project agents.

### Also in this release
- Agents run ordinary shell commands freely; destructive ones ask (#4).
- Delegation from the Main session to project agents (#3).
- Import an existing workspace from the wizard (#2).
