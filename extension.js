const vscode = require('vscode');

const SECRET = 'farsirouter.apiKey';
const config = () => vscode.workspace.getConfiguration('farsirouter');
const baseUrl = () => config().get('baseUrl').replace(/\/+$/, '');

class FarsiRouterProvider {
  constructor(secrets) {
    this.secrets = secrets;
    this.changed = new vscode.EventEmitter();
    this.onDidChangeLanguageModelChatInformation = this.changed.event;
  }

  refresh() { this.changed.fire(); }

  async askKey() {
    const key = await vscode.window.showInputBox({
      title: 'Farsi Router API key', password: true, ignoreFocusOut: true,
      prompt: 'Create a key in the farsirouter.ir panel'
    });
    if (key?.trim()) {
      await this.secrets.store(SECRET, key.trim());
      this.refresh();
    }
    return key?.trim();
  }

  async request(path, key, init = {}) {
    const res = await fetch(baseUrl() + path, {
      ...init,
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }
    });
    if (!res.ok) {
      const body = (await res.text()).slice(0, 600);
      throw new Error(`Farsi Router HTTP ${res.status}: ${body}`);
    }
    return res;
  }

  async fetchModels(key) {
    const json = await (await this.request('/models', key)).json();
    return json.data ?? [];
  }

  async provideLanguageModelChatInformation(options, _token) {
    let key = await this.secrets.get(SECRET);
    if (!key && !options.silent) key = await this.askKey();
    if (!key) return [];
    try {
      const wanted = config().get('models');
      const all = await this.fetchModels(key);
      return all
        .filter(m => !wanted.length || wanted.includes(m.id))
        .map(m => this.toInfo(m));
    } catch (err) {
      if (!options.silent) vscode.window.showErrorMessage(String(err.message ?? err));
      return [];
    }
  }

  toInfo(m) {
    const context = m.context_length ?? m.context_window ?? config().get('contextLength');
    const maxOut = m.top_provider?.max_completion_tokens ?? m.max_output_tokens ?? config().get('maxOutputTokens');
    const inputs = m.architecture?.input_modalities;
    const params = m.supported_parameters;
    return {
      id: m.id,
      name: m.name ?? m.id,
      family: m.id.split('/').pop(),
      version: '1.0.0',
      detail: 'Farsi Router',
      maxInputTokens: Math.max(1024, context - maxOut),
      maxOutputTokens: maxOut,
      capabilities: {
        // When the API says nothing, assume tools work (needed for Agent mode).
        toolCalling: params ? params.includes('tools') : true,
        imageInput: inputs ? inputs.includes('image') : false
      }
    };
  }

  async provideLanguageModelChatResponse(model, messages, options, progress, token) {
    const key = await this.secrets.get(SECRET) ?? await this.askKey();
    if (!key) throw new Error('Farsi Router API key is not set.');

    const body = { model: model.id, messages: convertMessages(messages), stream: true };
    for (const name of ['temperature', 'top_p', 'max_tokens']) {
      if (options.modelOptions?.[name] !== undefined) body[name] = options.modelOptions[name];
    }
    if (options.tools?.length) {
      body.tools = options.tools.map(t => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.inputSchema ?? { type: 'object', properties: {} }
        }
      }));
      body.tool_choice = options.toolMode === vscode.LanguageModelChatToolMode.Required ? 'required' : 'auto';
    }

    const abort = new AbortController();
    const sub = token.onCancellationRequested(() => abort.abort());
    const calls = new Map();

    const handle = chunk => {
      if (chunk.error) throw new Error(`Farsi Router: ${chunk.error.message ?? JSON.stringify(chunk.error)}`);
      const choice = chunk.choices?.[0];
      const delta = choice?.delta ?? choice?.message;
      if (!delta) return;
      if (delta.content) progress.report(new vscode.LanguageModelTextPart(delta.content));
      (delta.tool_calls ?? []).forEach((tc, i) => {
        const index = tc.index ?? i;
        const call = calls.get(index) ?? { id: '', name: '', args: '' };
        if (tc.id) call.id = tc.id;
        if (tc.function?.name) call.name = tc.function.name;
        call.args += tc.function?.arguments ?? '';
        calls.set(index, call);
      });
    };

    const handleLine = line => {
      if (!line.startsWith('data:')) return;
      const data = line.slice(5).trim();
      if (data && data !== '[DONE]') handle(JSON.parse(data));
    };

    try {
      const res = await this.request('/chat/completions', key, {
        method: 'POST', body: JSON.stringify(body), signal: abort.signal
      });
      if (res.headers.get('content-type')?.includes('application/json')) {
        handle(await res.json());
      } else {
        const decoder = new TextDecoder();
        let buffer = '';
        for await (const bytes of res.body) {
          buffer += decoder.decode(bytes, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop();
          lines.forEach(handleLine);
        }
        handleLine(buffer + decoder.decode());
      }
      for (const [index, c] of calls) {
        let input;
        try { input = JSON.parse(c.args || '{}'); }
        catch { throw new Error(`Model returned invalid arguments for tool "${c.name}".`); }
        progress.report(new vscode.LanguageModelToolCallPart(c.id || `call_${Date.now()}_${index}`, c.name, input));
      }
    } catch (err) {
      if (!token.isCancellationRequested) throw err;
    } finally {
      sub.dispose();
    }
  }

  async provideTokenCount(_model, text, _token) {
    // Rough estimate. 3 chars per token leaves margin for Persian text.
    const str = typeof text === 'string' ? text
      : text.content.map(p => p.value ?? (p.input ? JSON.stringify(p.input) : p.content ? textOf(p.content) : '')).join('');
    return Math.ceil(str.length / 3);
  }

  async manage() {
    const pick = await vscode.window.showQuickPick(
      ['Set API key', 'Choose models', 'Remove API key'], { title: 'Farsi Router' });
    if (pick === 'Set API key') await this.askKey();
    if (pick === 'Remove API key') { await this.secrets.delete(SECRET); this.refresh(); }
    if (pick === 'Choose models') await this.chooseModels();
  }

  async chooseModels() {
    const key = await this.secrets.get(SECRET) ?? await this.askKey();
    if (!key) return;
    try {
      const current = config().get('models');
      const items = (await this.fetchModels(key))
        .map(m => ({ label: m.id, picked: current.includes(m.id) }));
      const picked = await vscode.window.showQuickPick(items, {
        canPickMany: true, matchOnDescription: true, title: 'Models to show in chat (none = all)'
      });
      if (!picked) return;
      await config().update('models', picked.map(p => p.label), vscode.ConfigurationTarget.Global);
      this.refresh();
    } catch (err) {
      vscode.window.showErrorMessage(String(err.message ?? err));
    }
  }
}

function textOf(parts) {
  return parts.map(p => {
    if (p instanceof vscode.LanguageModelTextPart) return p.value;
    if (p instanceof vscode.LanguageModelDataPart && /^text\/|json/.test(p.mimeType)) {
      return Buffer.from(p.data).toString('utf8');
    }
    return '';
  }).join('');
}

function convertMessages(messages) {
  const out = [];
  for (const msg of messages) {
    const role = msg.role === vscode.LanguageModelChatMessageRole.Assistant ? 'assistant'
      : msg.role === vscode.LanguageModelChatMessageRole.User ? 'user' : 'system';
    const content = [];
    const toolCalls = [];
    for (const part of msg.content) {
      if (part instanceof vscode.LanguageModelToolCallPart) {
        toolCalls.push({ id: part.callId, type: 'function', function: { name: part.name, arguments: JSON.stringify(part.input ?? {}) } });
      } else if (part instanceof vscode.LanguageModelToolResultPart) {
        // Tool results must directly follow the assistant message that asked for them.
        out.push({ role: 'tool', tool_call_id: part.callId, content: textOf(part.content) });
      } else if (part instanceof vscode.LanguageModelDataPart && part.mimeType.startsWith('image/')) {
        const url = `data:${part.mimeType};base64,${Buffer.from(part.data).toString('base64')}`;
        content.push({ type: 'image_url', image_url: { url } });
      } else {
        const text = textOf([part]);
        if (text) content.push({ type: 'text', text });
      }
    }
    if (!content.length && !toolCalls.length) continue;
    const plain = content.every(c => c.type === 'text');
    const message = { role, content: plain ? content.map(c => c.text).join('') : content };
    if (toolCalls.length) message.tool_calls = toolCalls;
    out.push(message);
  }
  return out;
}

function activate(context) {
  const provider = new FarsiRouterProvider(context.secrets);
  context.subscriptions.push(
    vscode.lm.registerLanguageModelChatProvider('farsirouter', provider),
    vscode.commands.registerCommand('farsirouter.manage', () => provider.manage()),
    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('farsirouter')) provider.refresh();
    })
  );
}

module.exports = { activate };
