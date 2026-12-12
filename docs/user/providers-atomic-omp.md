# Set up Atomic or Oh My Pi

This fork adds native Atomic and Oh My Pi providers. Both are disabled until you enable them.

1. Install the provider on the server machine. Use `atomic` for Atomic or `omp` for Oh My Pi.
2. Open the provider in a terminal on the server and sign in there.
3. Enable the provider in **Settings → Providers** and refresh its models.

If the program is not on `PATH`, set **Binary path**. To use a different provider profile, set **Agent directory**. A managed server can restrict these settings.

## Choose project trust

Enable **Trust project resources** only for projects whose local provider configuration, extensions, and skills you trust. This setting does not sandbox the provider's tools.

## Check support before starting work

- Atomic requires **Full access** and does not support Plan mode, conversation rollback, forks, or restart restoration.
- Oh My Pi supports **Supervised** and **Full access**. Native restoration requires a session-file path; a session ID alone cannot restore a conversation.
- Native extension questions can request confirmation, a choice, text, or an editor response. Pending questions require the original provider process.
- Atomic workflow controls require a compatible native workflow controller. Unsupported controls return an error rather than report success.
- Oh My Pi can stop a workflow owned by its active turn. Independent background-workflow Stop and per-child Stop are not supported.
- Workflow source and transcript inspection are not connected to these providers' client views.

Use the provider's own updater or package manager to update its installation.
