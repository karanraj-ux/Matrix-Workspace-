export type PerchEdge = 'top' | 'bottom' | 'left' | 'right';

export interface PerchState {
  edge: PerchEdge;
  expanded: boolean;
  autoHide: boolean;
  hideOnFullscreen: boolean;
  oledMode: boolean;
}

export const isTauriDesktop = (): boolean =>
  typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

type InvokeFn = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

function getInvoke(): InvokeFn | null {
  if (!isTauriDesktop()) return null;
  const internals = (window as unknown as { __TAURI_INTERNALS__?: { invoke?: InvokeFn } })
    .__TAURI_INTERNALS__;
  return typeof internals?.invoke === 'function' ? internals.invoke : null;
}

export async function getPerchState(): Promise<PerchState | null> {
  const invoke = getInvoke();
  if (!invoke) return null;
  return invoke<PerchState>('get_perch_state');
}

export async function setPerchEdge(edge: PerchEdge): Promise<PerchState | null> {
  const invoke = getInvoke();
  if (!invoke) return null;
  return invoke<PerchState>('set_perch_edge', { edge });
}

export async function setPerchExpanded(expanded: boolean): Promise<PerchState | null> {
  const invoke = getInvoke();
  if (!invoke) return null;
  return invoke<PerchState>('set_perch_expanded', { expanded });
}

export async function updatePerchPrefs(prefs: {
  autoHide: boolean;
  hideOnFullscreen: boolean;
  oledMode: boolean;
}): Promise<PerchState | null> {
  const invoke = getInvoke();
  if (!invoke) return null;
  return invoke<PerchState>('update_perch_prefs', prefs);
}

export async function openExternalUrl(url: string): Promise<boolean> {
  const invoke = getInvoke();
  if (!invoke) {
    window.open(url, '_blank', 'noopener,noreferrer');
    return true;
  }
  try {
    await invoke('open_external_url', { url });
    return true;
  } catch {
    return false;
  }
}

export interface DesktopOAuthTokens {
  accessToken: string;
  refreshToken?: string;
  expiresIn: number;
}

export async function startDesktopOAuth(): Promise<DesktopOAuthTokens> {
  const invoke = getInvoke();
  if (!invoke) {
    throw new Error('Desktop OAuth is only available inside the Tauri app.');
  }
  return invoke<DesktopOAuthTokens>('start_desktop_oauth');
}
