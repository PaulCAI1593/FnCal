/**
 * 0.9.1 NAS 文件夹浏览层（任务书 §三·五 B / §三·六 D）。
 *
 * 三个用途：
 *   1. 选一个允许根目录下的文件夹（编辑器「文件夹」行、设置里的「附件存放位置」）；
 *   2. 浏览某个已绑定文件夹里的文件（列表不写盘，点开文件走 `/api/v1/folders/file`）；
 *   3. 0.9.18 N2：从 NAS 文件夹里多选文件，复制成日程附件（`mode: 'files'`）。
 *      跨目录累积选择，点「上传 N 个文件」把路径清单交给调用方；本模块仍不写盘。
 *
 * 只读：本模块没有任何写盘调用，只有 `testAttachmentStorage`（用户点「测试」才调，
 * 服务端在目标目录里建一个探测文件再删，用来判断能不能当附件库）。
 *
 * 交互沿用站内其它浮层：Escape 关闭、点遮罩关闭、焦点留在浮层里。
 * 移动端 390 宽下整页铺满（CSS `.folder-browser`）。
 */
import { el, clear } from './dom.js';
import { icon } from './icons.js';
import { t } from '../i18n/index.js';
import { listFolder, testAttachmentStorage } from './api-client.js';

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function baseName(path) {
  const text = String(path || '');
  const at = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\'));
  return at >= 0 ? text.slice(at + 1) : text;
}

/**
 * @param {{
 *   mode?: 'pick'|'browse'|'files',
 *   path?: string,
 *   title?: string,
 *   writable?: boolean,
 *   onPick?: (path: string) => void,
 *   onOpenFile?: (entry: {name:string,path:string,mime:string,bytes:number,kind:string}) => void,
 *   onPickFiles?: (paths: string[]) => void,
 * }} options
 */
export function openFolderBrowser({
  mode = 'pick',
  path = '',
  title = '',
  writable = false,
  onPick = null,
  onOpenFile = null,
  onPickFiles = null,
} = {}) {
  let current = String(path || '');
  let previousFocus = document.activeElement;
  let busy = false;
  /** 0.9.18 N2：files 模式的跨目录选择（path → entry），顺序按点击先后。 */
  const selected = new Map();

  const heading = el('h2', { class: 'folder-browser__title', text: title || t('folderBrowser.title') });
  const crumb = el('p', { class: 'folder-browser__crumb' });
  const status = el('p', { class: 'folder-browser__status', role: 'status' });
  const list = el('ul', { class: 'folder-browser__list', role: 'list' });
  const empty = el('p', { class: 'folder-browser__empty', text: t('folderBrowser.empty'), hidden: true });
  const pickBtn = el('button', {
    class: 'btn btn--primary',
    type: 'button',
    text: t('folderBrowser.pick'),
    on: { click: () => pick() },
  });
  const testBtn = el('button', {
    class: 'btn',
    type: 'button',
    text: t('folderBrowser.test'),
    hidden: !writable,
    on: { click: () => void runTest() },
  });
  const upBtn = el('button', {
    class: 'btn btn--ghost',
    type: 'button',
    text: t('folderBrowser.up'),
    on: { click: () => void goUp() },
  });
  const countEl = el('span', {
    class: 'folder-browser__count',
    text: t('folderBrowser.selected', { n: 0 }),
    hidden: mode !== 'files',
  });
  const attachBtn = el('button', {
    class: 'btn btn--primary',
    type: 'button',
    text: t('folderBrowser.attach', { n: 0 }),
    disabled: true,
    hidden: mode !== 'files',
    on: { click: () => attach() },
  });
  const closeBtn = el('button', {
    class: 'icon-btn',
    type: 'button',
    'aria-label': t('common.close'),
    html: icon('close'),
    on: { click: () => close() },
  });

  const root = el('div', { class: 'folder-browser', role: 'dialog', 'aria-modal': 'true', 'aria-label': heading.textContent, tabindex: '-1' }, [
    el('div', { class: 'folder-browser__head' }, [heading, closeBtn]),
    el('div', { class: 'folder-browser__body' }, [crumb, status, list, empty]),
    el('div', { class: 'folder-browser__foot' }, [
      upBtn,
      el('span', { class: 'spacer' }),
      countEl,
      testBtn,
      mode === 'pick' ? pickBtn : el('span'),
      mode === 'files' ? attachBtn : null,
    ]),
  ]);

  function setStatus(message, tone) {
    status.textContent = message || '';
    status.hidden = !message;
    status.dataset.tone = tone || '';
  }

  async function load(target) {
    if (busy) return;
    busy = true;
    setStatus('');
    clear(list);
    try {
      const res = await listFolder(target);
      current = String((res && res.path) || '');
      crumb.textContent = current ? current : t('folderBrowser.roots');
      pickBtn.disabled = !current;
      upBtn.disabled = !current;
      const entries = Array.isArray(res && res.entries) ? res.entries : [];
      // 0.9.10（G5）：根目录层为空说明实例没有授权任何可绑定目录，给出下一步，
      // 而不是一句「这个文件夹是空的」。只加文案，不做授权逻辑。
      // 0.9.16 B8（口径 §B8 目标 3）：根层空态分因——未启用授权 / 收窄到 0 / 其它。
      // 0.9.28：非管理员受「文件夹访问权限」约束且一条都没授予时，先说用户视角那句；
      // 否则会落到「已收窄到 0 个，请到设置→附件检查」，指向普通用户看不到的管理员设置项。
      const authInfo = res && res.authorisation;
      const grantInfo = res && res.grant;
      const rootEmpty = !current && !entries.length;
      empty.textContent = rootEmpty
        ? grantInfo && grantInfo.restricted && Number(grantInfo.grantedCount) === 0
          ? t('folderBrowser.noGrants')
          : authInfo && authInfo.enabled === false
            ? t('folderBrowser.noRootsNoAuth')
            : authInfo && authInfo.enabled === true && Number(authInfo.effectiveCount) === 0
              ? t('folderBrowser.noRootsNarrowed')
              : t('folderBrowser.noRoots')
        : t('folderBrowser.empty');
      empty.hidden = entries.length > 0;
      for (const entry of entries) list.append(renderEntry(entry));
      if (res && res.truncated) setStatus(t('folderBrowser.truncated', { total: Number(res.total) || 0 }), 'warn');
      updateFooter();
    } catch (err) {
      current = '';
      crumb.textContent = t('folderBrowser.roots');
      pickBtn.disabled = true;
      upBtn.disabled = true;
      empty.hidden = false;
      setStatus((err && err.message) || t('folderBrowser.failed'), 'danger');
    } finally {
      busy = false;
    }
  }

  function renderEntry(entry) {
    const isDir = entry && entry.type === 'dir';
    const name = (entry && entry.name) || '';
    const meta = isDir
      ? entry.root
        ? t('folderBrowser.rootTag')
        : ''
      : `${formatBytes(entry.bytes)}${entry.previewable ? '' : ` · ${t('folderBrowser.downloadOnly')}`}`;
    const isChosen = !isDir && selected.has(String((entry && entry.path) || ''));
    const button = el('button', {
      class: `folder-browser__row${isDir ? ' folder-browser__row--dir' : ''}${isChosen ? ' folder-browser__row--selected' : ''}`,
      type: 'button',
      title: (entry && entry.path) || name,
      'aria-pressed': mode === 'files' && !isDir ? String(isChosen) : null,
      on: {
        click: () => {
          if (isDir) {
            void load(entry.path);
            return;
          }
          if (mode === 'browse' && onOpenFile) onOpenFile(entry);
          else if (mode === 'files') toggleSelect(entry, button);
        },
      },
    }, [
      el('span', { class: 'folder-browser__icon', html: icon(isDir ? 'folder' : 'file') }),
      el('span', { class: 'folder-browser__name', text: name }),
      meta ? el('span', { class: 'folder-browser__meta', text: meta }) : null,
    ]);
    if (!isDir && mode === 'pick') {
      button.disabled = true;
      button.setAttribute('aria-disabled', 'true');
    }
    return el('li', { class: 'folder-browser__item' }, [button]);
  }

  /** files 模式：点文件切换选中；跨目录不清空。 */
  function toggleSelect(entry, button) {
    const key = String((entry && entry.path) || '');
    if (!key) return;
    if (selected.has(key)) selected.delete(key);
    else selected.set(key, entry);
    const on = selected.has(key);
    button.classList.toggle('folder-browser__row--selected', on);
    button.setAttribute('aria-pressed', String(on));
    updateFooter();
  }

  function updateFooter() {
    const n = selected.size;
    countEl.textContent = t('folderBrowser.selected', { n });
    countEl.hidden = mode !== 'files';
    attachBtn.textContent = t('folderBrowser.attach', { n });
    attachBtn.disabled = n === 0 || busy;
    attachBtn.hidden = mode !== 'files';
  }

  function attach() {
    const paths = [...selected.keys()];
    if (!paths.length) return;
    close();
    if (onPickFiles) onPickFiles(paths);
  }

  async function goUp() {
    if (!current || busy) return;
    const cut = current.replace(/[\\/]+$/, '');
    const at = Math.max(cut.lastIndexOf('/'), cut.lastIndexOf('\\'));
    const parent = at > 0 ? cut.slice(0, at) : '';
    // 0.9.17 U3：先取允许根目录。当前就是某个根、或父路径不在任何根之下时，
    // 直接回根列表层并清状态，避免把越界父目录交给服务端换回 403 文案。
    let roots = [];
    try {
      const res = await listFolder('');
      roots = (Array.isArray(res && res.entries) ? res.entries : [])
        .filter((entry) => entry && entry.type === 'dir' && entry.root)
        .map((entry) => String(entry.path || '').replace(/[\\/]+$/, ''))
        .filter(Boolean);
    } catch {
      roots = [];
    }
    const underRoot = (target) => roots.some((rootDir) => target === rootDir || target.startsWith(`${rootDir}/`));
    if (!parent || !roots.length || !underRoot(parent)) {
      setStatus('');
      await load('');
      return;
    }
    await load(parent);
  }

  async function runTest() {
    if (!current || busy) return;
    busy = true;
    testBtn.disabled = true;
    setStatus(t('folderBrowser.testing'));
    try {
      await testAttachmentStorage(current);
      setStatus(t('folderBrowser.testOk'), 'ok');
    } catch (err) {
      setStatus((err && err.message) || t('folderBrowser.testFailed'), 'danger');
    } finally {
      busy = false;
      testBtn.disabled = false;
    }
  }

  function pick() {
    if (!current) return;
    const chosen = current;
    close();
    if (onPick) onPick(chosen);
  }

  function onKeydown(event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    }
  }

  function close() {
    document.removeEventListener('keydown', onKeydown, true);
    root.remove();
    if (previousFocus && typeof previousFocus.focus === 'function' && document.contains(previousFocus)) {
      previousFocus.focus();
    }
  }

  document.addEventListener('keydown', onKeydown, true);
  document.body.append(root);
  root.focus();
  void load(String(path || ''));
  return { close, element: root, reload: () => load(current), get path() { return current; }, nameOf: baseName };
}
