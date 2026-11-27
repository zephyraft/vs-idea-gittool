import * as vscode from 'vscode';

/**
 * Moves a just-created webview panel into its own window starting with VS Code 1.88 when
 * `ideagittool.dialogs.openInNewWindow` is on, so dialogs and the merge window float like in IntelliJ.
 * The window closes by itself when the panel is disposed.
 */
export async function popOutIfConfigured(panel: vscode.WebviewPanel): Promise<void> {
  if (!vscode.workspace.getConfiguration('ideagittool').get<boolean>('dialogs.openInNewWindow', false)) return;
  // Auxiliary windows gained webview support in VS Code 1.88.
  const [major, minor] = vscode.version.split('.').map(Number);
  if (major === 1 && minor < 88) return;
  // The command acts on the active editor, so make sure the panel is the active one.
  panel.reveal(undefined, false);
  try {
    await vscode.commands.executeCommand('workbench.action.moveEditorToNewWindow');
  } catch {
    // Keep the panel as an editor tab if the command is unavailable.
  }
}
