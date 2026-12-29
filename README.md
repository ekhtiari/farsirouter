# Farsi Router for VS Code Chat

A VS Code extension that adds [Farsi Router](https://farsirouter.ir) models to the chat model picker.

## Features
- Streaming responses
- Tool calling (Agent mode)
- Image input, when the API reports support
- API key kept in VS Code secret storage
- Choose which models to show

## Install
Requires VS Code 1.104 or later.

    npx @vscode/vsce package
    code --install-extension farsirouter-chat-0.1.0.vsix

## Set up
1. Command Palette > "Farsi Router: Manage" > Set API key.
2. Run it again > Choose models.
3. Open Chat and pick a model. If it is missing, open "Chat: Manage Language Models" and unhide it.

## Develop
Plain JavaScript, no build step. Open the folder in VS Code and press F5.

## Note
Unofficial extension. Covers chat only, not inline completions.

## Files
Get new version from realse section
