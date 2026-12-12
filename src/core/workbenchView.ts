import { z } from 'zod';
import type { WorkbenchRequest } from './workbench.js';

export const workbenchViewResponseSchema = z.object({
  status: z.number().int().nonnegative(),
  headers: z.record(z.string(), z.string()),
  body: z.string(),
  elapsedMs: z.number().nonnegative(),
  cookies: z.array(z.string()).optional(),
});

export type WorkbenchViewResponse = z.infer<typeof workbenchViewResponseSchema>;

export interface WorkbenchFormValues {
  bodyType: string;
  body: string;
  authMode: WorkbenchRequest['auth']['mode'];
  auth: string;
}

export function workbenchFormValues(model: WorkbenchRequest): WorkbenchFormValues {
  const bodyType = model.body.type === 'raw' ? 'raw-' + model.body.format : model.body.type;
  const body = model.body.type === 'raw'
    ? model.body.value
    : model.body.type === 'file'
      ? model.body.path
      : model.body.type === 'multipart'
        ? model.body.fields.map((field) =>
          (field.kind === 'file' ? '@' : '') + field.name + (field.value ? '=' + field.value : ''),
        ).join('\n')
        : model.body.type === 'form-urlencoded'
          ? model.body.fields.map((field) => field.name + (field.value ? '=' + field.value : '')).join('\n')
        : '';
  let authFields: Array<[string, string]> = [];
  switch (model.auth.mode) {
    case 'basic':
      authFields = [['username', model.auth.username], ['password', model.auth.password]];
      break;
    case 'bearer':
    case 'jwt':
      authFields = [['token', model.auth.token], ['scheme', model.auth.scheme ?? 'Bearer']];
      break;
    case 'api-key':
      authFields = [['name', model.auth.name], ['value', model.auth.value], ['placement', model.auth.placement]];
      break;
    case 'oauth2':
      authFields = [['profile', model.auth.profile]];
      break;
    case 'client-cert':
      authFields = [
        ['certificate', model.auth.certificate],
        ['key', model.auth.key],
        ...(model.auth.ca ? [['ca', model.auth.ca] as [string, string]] : []),
      ];
      break;
  }
  return {
    bodyType,
    body,
    authMode: model.auth.mode,
    auth: authFields.map(([name, value]) => name + '=' + value).join('\n'),
  };
}

export const workbenchViewMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('workbench.send') }),
  z.object({ type: z.literal('workbench.cancel') }),
  z.object({ type: z.literal('workbench.formChanged'), model: z.unknown() }),
  z.object({ type: z.literal('workbench.sourceChanged'), source: z.string().max(2_000_000) }),
]);

export type WorkbenchViewMessage = z.infer<typeof workbenchViewMessageSchema>;

export function parseWorkbenchViewMessage(value: unknown): WorkbenchViewMessage | null {
  const parsed = workbenchViewMessageSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function truncateWorkbenchResponseBody(body: string, maxBytes = 1_000_000): string {
  if (Buffer.byteLength(body, 'utf8') <= maxBytes) return body;
  let out = '';
  let bytes = 0;
  for (const char of body) {
    const size = Buffer.byteLength(char, 'utf8');
    if (bytes + size > maxBytes) break;
    out += char;
    bytes += size;
  }

   return `${out}\n[Response truncated at ${maxBytes} bytes]`;
}

export async function readBoundedWorkbenchResponseBody(
    stream: AsyncIterable<Uint8Array>,
    maxBytes = 1_000_000,
  ): Promise<string> {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
      throw new RangeError('maxBytes must be a non-negative safe integer');
    }
    const decoder = new TextDecoder();
    let bytesRead = 0;
    let body = '';
    let truncated = false;
    for await (const chunk of stream) {
      const remaining = maxBytes - bytesRead;
      if (remaining === 0) {
        truncated = true;
        break;
      }
      const accepted = chunk.subarray(0, remaining);
      body += decoder.decode(accepted, { stream: true });
      bytesRead += accepted.byteLength;
      if (accepted.byteLength < chunk.byteLength) {
        truncated = true;
        break;
      }
    }
    body += decoder.decode();
    return truncated ? `${body}\n[Response truncated at ${maxBytes} bytes]` : body;
  }

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function buildWorkbenchHtml(initialSource: string, nonce: string): string {
  const source = escapeHtml(initialSource);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'">
  <style>
    :root { color-scheme: light dark; }
    body { margin: 0; font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); }
    .bar { display:flex; gap:8px; padding:10px; border-bottom:1px solid var(--vscode-panel-border); }
    select,input,textarea,button { font: inherit; color:var(--vscode-input-foreground); background:var(--vscode-input-background); border:1px solid var(--vscode-input-border); border-radius:3px; }
    select,input { height:28px; }
    button { padding:5px 10px; cursor:pointer; }
    button.primary { background:var(--vscode-button-background); color:var(--vscode-button-foreground); }
    button:focus-visible,input:focus-visible,textarea:focus-visible { outline:2px solid var(--vscode-focusBorder); outline-offset:1px; }
    #url { flex:1; min-width:0; }
    .tabs { display:flex; gap:2px; padding:6px 10px 0; border-bottom:1px solid var(--vscode-panel-border); }
    .tab { border:0; border-bottom:2px solid transparent; background:transparent; }
    .tab[aria-selected="true"] { border-bottom-color:var(--vscode-focusBorder); }
    .pane { display:none; padding:10px; }
    .pane.active { display:block; }
    .layout { display:grid; grid-template-columns:minmax(280px,1fr) minmax(280px,1fr); min-height:260px; }
    textarea { width:100%; box-sizing:border-box; min-height:220px; resize:vertical; font-family:var(--vscode-editor-font-family,monospace); }
    pre { white-space:pre-wrap; overflow-wrap:anywhere; max-height:320px; overflow:auto; background:var(--vscode-textBlockQuote-background); padding:8px; }
    .meta { color:var(--vscode-descriptionForeground); font-size:12px; }
    @media(max-width:700px){ .layout{grid-template-columns:1fr;} }
  </style>
</head>
<body>
  <main aria-label="Request workbench">
    <div class="bar" role="group" aria-label="Request sender">
      <label><span class="meta">Method</span><select id="method" aria-label="HTTP method"><option>GET</option><option>POST</option><option>PUT</option><option>DELETE</option><option>PATCH</option><option>HEAD</option><option>OPTIONS</option><option>TRACE</option></select></label>
      <input id="url" aria-label="Request URL" placeholder="https://example.test/api">
      <button id="send" class="primary" type="button">Send</button>
      <button id="cancel" type="button">Cancel</button>
    </div>
    <div class="tabs" role="tablist" aria-label="Request sections">
      <button class="tab" role="tab" aria-selected="true" aria-controls="source-pane" id="source-tab">Source</button>
      <button class="tab" role="tab" aria-selected="false" aria-controls="params-pane" id="params-tab">Params</button>
      <button class="tab" role="tab" aria-selected="false" aria-controls="headers-pane" id="headers-tab">Headers</button>
      <button class="tab" role="tab" aria-selected="false" aria-controls="body-pane" id="body-tab">Body</button>
      <button class="tab" role="tab" aria-selected="false" aria-controls="auth-pane" id="auth-tab">Auth</button>
      <button class="tab" role="tab" aria-selected="false" aria-controls="tests-pane" id="tests-tab">Scripts/tests</button>
      <button class="tab" role="tab" aria-selected="false" aria-controls="response-pane" id="response-tab">Response</button>
    </div>
    <section id="source-pane" class="pane active" role="tabpanel" aria-labelledby="source-tab">
      <label for="source" class="meta">Canonical .http source</label>
      <textarea id="source" aria-label="HTTP source">${source}</textarea>
    </section>
    <section id="params-pane" class="pane" role="tabpanel" aria-labelledby="params-tab">
      <label>Query parameters<textarea id="params" aria-label="Query parameters (name=value per line)"></textarea></label>
    </section>
    <section id="headers-pane" class="pane" role="tabpanel" aria-labelledby="headers-tab">
      <label>Headers<textarea id="headers" aria-label="Headers (name: value per line)"></textarea></label>
    </section>
    <section id="body-pane" class="pane" role="tabpanel" aria-labelledby="body-tab">
      <label for="body-type">Body type</label>
      <select id="body-type" aria-label="Body type"><option value="none">None</option><option value="raw-json">JSON</option><option value="raw-text">Text</option><option value="form-urlencoded">Form URL encoded</option><option value="multipart">Multipart</option><option value="file">File</option></select>
      <textarea id="body" aria-label="Request body"></textarea>
    </section>
    <section id="auth-pane" class="pane" role="tabpanel" aria-labelledby="auth-tab">
      <label for="auth-mode">Auth mode</label>
      <select id="auth-mode" aria-label="Auth mode"><option value="none">None</option><option value="bearer">Bearer</option><option value="basic">Basic</option><option value="api-key">API key</option><option value="jwt">JWT</option><option value="oauth2">OAuth2 profile</option><option value="client-cert">Client certificate</option></select>
      <textarea id="auth" aria-label="Auth values (key=value per line)"></textarea>
      <p class="meta">Secrets are held only in the live request; the workbench restore state does not retain them.</p>
    </section>
    <section id="tests-pane" class="pane" role="tabpanel" aria-labelledby="tests-tab">
      <label>Scripts/tests<textarea id="scripts" aria-label="Scripts and test directives"></textarea></label>
    </section>
    <section id="response-pane" class="pane" role="tabpanel" aria-labelledby="response-tab">
      <div id="response-meta" class="meta">No response</div>
      <h2>Headers</h2><pre id="response-headers"></pre>
      <h2>Cookies</h2><pre id="response-cookies"></pre>
      <label for="response-format">Body view</label>
      <select id="response-format" aria-label="Response body view"><option value="pretty">Pretty</option><option value="raw">Raw</option><option value="preview">Preview</option></select>
      <h2>Body</h2><pre id="response-body"></pre>
    </section>
  </main>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const tabs = [...document.querySelectorAll('.tab')];
    let responseData;
    function renderResponseBody() {
      if(!responseData) return;
      const mode=document.querySelector('#response-format').value;
      let body=responseData.body;
      if(mode==='pretty' && /(?:application\\/json|\\+json)(?:\\s*;|$)/i.test(responseData.contentType||'')) {
        try { body=JSON.stringify(JSON.parse(body),null,2); } catch {}
      }
      if(mode==='preview' && body.length>4000) body=body.slice(0,4000)+'\\n[Preview truncated]';
      document.querySelector('#response-body').textContent=body;
    }
    function selectTab(tab) {
      tabs.forEach(t => t.setAttribute('aria-selected', String(t === tab)));
      document.querySelectorAll('.pane').forEach(pane => pane.classList.remove('active'));
      document.getElementById(tab.getAttribute('aria-controls')).classList.add('active');
    }
    tabs.forEach(tab => tab.addEventListener('click', () => selectTab(tab)));
    document.querySelector('#response-format').addEventListener('change', renderResponseBody);
    document.querySelector('#send').addEventListener('click', () => vscode.postMessage({type:'workbench.send'}));
    document.querySelector('#cancel').addEventListener('click', () => vscode.postMessage({type:'workbench.cancel'}));
    document.querySelector('#source').addEventListener('change', () => vscode.postMessage({type:'workbench.sourceChanged', source:document.querySelector('#source').value}));
    document.querySelectorAll('#method,#url,#params,#headers,#body,#body-type,#auth,#auth-mode,#scripts').forEach(element => {
      element.addEventListener('change', () => {
        const fields = (id, separator) => document.querySelector('#'+id).value.split(/\\r?\\n/).filter(Boolean).map(line => {
          const i = line.indexOf(separator);
          if (i < 0) return {name:line,value:'',enabled:true};
          return {name:line.slice(0,i).trim(),value:line.slice(i+1).trim(),enabled:true};
        });
        const bodyType=document.querySelector('#body-type').value;
        const bodyText=document.querySelector('#body').value;
        let body={type:'none'};
        if(bodyType==='raw-json') body={type:'raw',format:'json',value:bodyText};
        if(bodyType==='raw-text') body={type:'raw',format:'text',value:bodyText};
        if(bodyType==='form-urlencoded') body={type:'form-urlencoded',fields:fields('body','=')};
        if(bodyType==='multipart') body={type:'multipart',fields:bodyText.split(/\\r?\\n/).filter(Boolean).map(line=>{
          const i=line.indexOf('='), rawName=i<0?line:line.slice(0,i);
          const file=rawName.startsWith('@');
          return {name:file?rawName.slice(1):rawName,value:i<0?'':line.slice(i+1),kind:file?'file':'text',enabled:true};
        })};
        if(bodyType==='file') body={type:'file',path:bodyText};
        const authMode=document.querySelector('#auth-mode').value;
        const authValues=Object.fromEntries(document.querySelector('#auth').value.split(/\\r?\\n/).filter(Boolean).map(line => {
          const i=line.indexOf('='); return i<0?[line,'']:[line.slice(0,i).trim(),line.slice(i+1).trim()];
        }));
        let auth={mode:'none'};
        if(authMode==='bearer') auth={mode:'bearer',token:authValues.token||'',scheme:authValues.scheme||'Bearer'};
        if(authMode==='basic') auth={mode:'basic',username:authValues.username||'',password:authValues.password||''};
        if(authMode==='api-key') auth={mode:'api-key',name:authValues.name||'',value:authValues.value||'',placement:authValues.placement==='query'?'query':'header'};
        if(authMode==='jwt') auth={mode:'jwt',token:authValues.token||'',scheme:authValues.scheme||'Bearer'};
        if(authMode==='oauth2') auth={mode:'oauth2',profile:authValues.profile||''};
        if(authMode==='client-cert') auth={mode:'client-cert',certificate:authValues.certificate||'',key:authValues.key||'',ca:authValues.ca};
        vscode.postMessage({type:'workbench.formChanged',model:{
          method:document.querySelector('#method').value,url:document.querySelector('#url').value,
          params:fields('params','='),headers:fields('headers',':'),body,auth,
          scripts:document.querySelector('#scripts').value.split(/\\r?\\n/).filter(Boolean),settings:{}
        }});
      });
    });
    window.addEventListener('message', event => {
      const message=event.data;
      if(message.type==='workbench.load') {
        if(message.restoreState) vscode.setState(message.restoreState);
        document.querySelector('#method').value=message.model.method;
        document.querySelector('#url').value=message.model.url;
        document.querySelector('#params').value=message.model.params.map(f=>f.name+(f.value?'='+f.value:'')).join('\\n');
        document.querySelector('#headers').value=message.model.headers.map(f=>f.name+(f.value?': '+f.value:'')).join('\\n');
        document.querySelector('#body-type').value=message.form.bodyType;
        document.querySelector('#body').value=message.form.body;
        document.querySelector('#auth-mode').value=message.form.authMode;
        document.querySelector('#auth').value=message.form.auth;
        document.querySelector('#source').value=message.source;
        document.querySelector('#scripts').value=(message.model.scripts||[]).join('\\n');
      }
      if(message.type==='workbench.response') {
        responseData={body:message.response.body,contentType:Object.entries(message.response.headers).find(([name])=>name.toLowerCase()==='content-type')?.[1]||''};
        document.querySelector('#response-meta').textContent='HTTP '+message.response.status+' · '+message.response.elapsedMs+'ms';
        document.querySelector('#response-headers').textContent=Object.entries(message.response.headers).map(([k,v])=>k+': '+v).join('\\n');
        document.querySelector('#response-cookies').textContent=(message.response.cookies||[]).map(cookie=>cookie.split(';').map(part=>part.trim()).join('; ')).join('\\n');
        renderResponseBody();
        selectTab(document.querySelector('#response-tab'));
      }
      if(message.type==='workbench.error') {
        responseData=undefined;
        document.querySelector('#response-meta').textContent='Request failed';
        document.querySelector('#response-headers').textContent='';
        document.querySelector('#response-cookies').textContent='';
        document.querySelector('#response-body').textContent=message.message;
        selectTab(document.querySelector('#response-tab'));
      }
    });
  </script>
</body>
</html>`;
}
