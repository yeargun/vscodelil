'use strict';

const vscode = require('vscode');
const path = require('path');

/**
 * @param {vscode.ExtensionContext} context
 */
function activate(context) {
  const output = vscode.window.createOutputChannel('LilScript Demo');
  output.appendLine('LilScript JS Extension activated!');
  output.appendLine('VS Code API version: ' + vscode.version);
  output.appendLine('Extension path: ' + context.extensionPath);

  const statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusItem.text = '$(sparkle) LilScript JS';
  statusItem.tooltip = 'Click to run LilScript: Hello from JS Extension';
  statusItem.command = 'lilscript.hello';
  statusItem.show();

  const diagnostics = vscode.languages.createDiagnosticCollection('lilscript-demo');

  let pingCount = 0;

  const helloCmd = vscode.commands.registerCommand('lilscript.hello', async () => {
    output.appendLine('Command executed: lilscript.hello');
    const choice = await vscode.window.showInformationMessage(
      'Hello from a real plain-JS VS Code extension running in Code - LilScript!',
      'Open Webview',
      'Report Diagnostic'
    );
    if (choice === 'Open Webview') {
      await vscode.commands.executeCommand('lilscript.webviewDemo');
    } else if (choice === 'Report Diagnostic') {
      await vscode.commands.executeCommand('lilscript.diagnose');
    }
    return 'hello-ok';
  });

  const webviewCmd = vscode.commands.registerCommand('lilscript.webviewDemo', () => {
    output.appendLine('Command executed: lilscript.webviewDemo');
    const panel = vscode.window.createWebviewPanel(
      'lilscriptDemo',
      'LilScript JS Webview',
      vscode.ViewColumn.One,
      { enableScripts: true }
    );

    panel.webview.html = getWebviewHtml(vscode.version);

    const msgSub = panel.webview.onDidReceiveMessage((msg) => {
      if (msg && msg.type === 'ping') {
        pingCount += 1;
        output.appendLine('Webview ping #' + pingCount + ': ' + JSON.stringify(msg));
        statusItem.text = '$(sparkle) LilScript JS (' + pingCount + ')';
        panel.webview.postMessage({
          type: 'pong',
          count: pingCount,
          echo: msg.payload || '',
          runtime: 'Node ' + process.version + ' / Code - LilScript ' + vscode.version
        });
      }
    });

    panel.onDidDispose(() => {
      msgSub.dispose();
      output.appendLine('Webview panel disposed.');
    });

    return 'webview-opened';
  });

  const diagnoseCmd = vscode.commands.registerCommand('lilscript.diagnose', () => {
    output.appendLine('Command executed: lilscript.diagnose');
    let targetUri;
    if (vscode.window.activeTextEditor && vscode.window.activeTextEditor.document) {
      targetUri = vscode.window.activeTextEditor.document.uri;
    } else if (vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0) {
      targetUri = vscode.Uri.file(path.join(vscode.workspace.workspaceFolders[0].uri.fsPath, 'sample.js'));
    } else {
      targetUri = vscode.Uri.file(path.join(context.extensionPath, 'extension.js'));
    }

    const warnRange = new vscode.Range(new vscode.Position(0, 0), new vscode.Position(0, 12));
    const warnDiag = new vscode.Diagnostic(
      warnRange,
      'Sample Warning reported by lilscript-hello JS extension',
      vscode.DiagnosticSeverity.Warning
    );
    warnDiag.source = 'lilscript-demo';
    warnDiag.code = 'LIL001';

    const infoRange = new vscode.Range(1, 0, 1, 10);
    const infoDiag = new vscode.Diagnostic(
      infoRange,
      'Sample Hint: require("vscode") works natively in Code - LilScript!',
      vscode.DiagnosticSeverity.Information
    );
    infoDiag.source = 'lilscript-demo';
    infoDiag.code = 'LIL002';

    diagnostics.set(targetUri, [warnDiag, infoDiag]);
    output.appendLine('Published 2 diagnostics for ' + targetUri.fsPath);
    vscode.window.showInformationMessage('Reported 2 sample diagnostics for ' + path.basename(targetUri.fsPath));
    return 2;
  });

  context.subscriptions.push(output, statusItem, diagnostics, helloCmd, webviewCmd, diagnoseCmd);

  return {
    name: 'lilscript-hello',
    getPingCount: () => pingCount
  };
}

function deactivate() {
  // Cleaned up via context.subscriptions
}

function getWebviewHtml(apiVersion) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>LilScript JS Webview</title>
  <style>
    body {
      font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, sans-serif);
      color: var(--vscode-editor-foreground, #cccccc);
      background: var(--vscode-editor-background, #1e1e1e);
      padding: 24px;
      line-height: 1.5;
    }
    .card {
      max-width: 560px;
      border: 1px solid var(--vscode-panel-border, #3c3c3c);
      border-radius: 6px;
      padding: 20px;
    }
    h1 { margin-top: 0; font-size: 20px; }
    button {
      background: var(--vscode-button-background, #0e639c);
      color: var(--vscode-button-foreground, #ffffff);
      border: none;
      border-radius: 3px;
      padding: 8px 14px;
      font-size: 13px;
      cursor: pointer;
    }
    pre {
      margin-top: 14px;
      padding: 12px;
      border-radius: 4px;
      background: rgba(128, 128, 128, 0.12);
      white-space: pre-wrap;
    }
  </style>
</head>
<body>
  <div class="card">
    <h1>LilScript JS Extension Webview</h1>
    <p>Served by <code>itslil.lilscript-hello</code> over the real <code>vscode</code> API (v${apiVersion}).</p>
    <button id="pingBtn">Send Ping to Extension Host</button>
    <pre id="log">Ready. Click the button to test acquireVsCodeApi().postMessage() round-trip.</pre>
  </div>
  <script>
    const vscode = acquireVsCodeApi();
    const log = document.getElementById('log');
    let sent = 0;
    document.getElementById('pingBtn').addEventListener('click', () => {
      sent += 1;
      vscode.postMessage({ type: 'ping', payload: 'hello #' + sent });
      log.textContent = 'Sent ping #' + sent + ', waiting for Extension Host reply...';
    });
    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (msg && msg.type === 'pong') {
        log.textContent = 'Received pong #' + msg.count + ' (' + msg.echo + ')\\nFrom: ' + msg.runtime;
      }
    });
  </script>
</body>
</html>`;
}

module.exports = {
  activate,
  deactivate
};
