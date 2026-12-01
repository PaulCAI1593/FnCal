/**
 * 0.9.0 附件预览层。
 *
 * 四类分支（任务书 §四.4）：
 *   - 图片：等比放进舞台；
 *   - PDF：`<iframe>` 直接给同源地址（服务端带 nosniff 与 sandbox CSP）；
 *   - 文本：`fetch` 取前 200 KB 放 `pre`，超出提示「只显示前 200 KB」；
 *   - 其余（理论上白名单只有这四类，兜底）：只给下载按钮。
 *
 * 0.9.14（用户第 5 条）：顶部栏居中显示「当前/总数」（如 1/10），分母是这条日程的
 * 全部附件。序号与左右箭头必须走同一个序列，所以箭头按全部附件翻页（图片、PDF、
 * 文本、视频都能翻），不再只跳图片；只有一个附件时不显示序号。
 *
 * 移动端 390 宽全屏（CSS 里 100% 宽高），右上角关闭按钮固定。
 * 键位：Escape 关闭，左右箭头按附件顺序切换。
 *
 * 0.9.18 N4：底部缩略图条收**全部附件**（≥2 条才出现）；非图片格显示类型小图标
 * （与详情卡 N3 同一套），可点切到该条，当前项高亮对非图片同样生效。预览主体分支不变。
 */
import { el } from './dom.js';
import { icon } from './icons.js';
import { t } from '../i18n/index.js';
import { attachmentUrl } from './api-client.js';

const TEXT_PREVIEW_BYTES = 200 * 1024;

function isVideo(mime) {
  return typeof mime === 'string' && /^video\//.test(mime);
}

function isImage(mime) {
  return typeof mime === 'string' && mime.startsWith('image/');
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** 0.9.18 N4：非图片附件的类型小图标（与详情卡 N3 同一套）。 */
function attachmentTypeIcon(mime) {
  return typeof mime === 'string' && isVideo(mime) ? 'video' : 'file';
}

/**
 * @param {{items: Array<{id:string,name:string,mime:string,bytes:number}>, index?: number, readOnly?: boolean}} options
 *   readOnly 由调用方按 B 态（来自绑定文件夹）传入；条目自带 storage 时也认。
 *   缩略图条只收图片（≥2 张才出现），翻页序号仍按全部附件计。
 */
export function openAttachmentViewer({ items = [], index = 0, readOnly = false } = {}) {
  const list = (Array.isArray(items) ? items : []).filter((item) => item && item.id);
  if (!list.length) return null;
  let at = Math.min(Math.max(Number(index) || 0, 0), list.length - 1);
  let previousFocus = document.activeElement;

  const title = el('span', { class: 'attach-viewer__name' });
  const meta = el('span', { class: 'attach-viewer__meta' });
  // 0.9.14（用户第 5 条）：顶部居中的「当前/总数」，纯展示、不接收点击。
  const counter = el('span', { class: 'attach-viewer__counter' });
  // 0.9.15 任务 C（规格 1 §6.3）：B 态（来自绑定文件夹）在文件名后标「只读」。
  // 徽标是 .attach-viewer__info 的直接子项，不能塞进会被省略号裁掉的文件名里。
  const readonlyBadge = el('span', {
    class: 'attach-viewer__readonly',
    text: t('view.attachmentReadOnly') || '只读',
  });
  const info = el('div', { class: 'attach-viewer__info' }, [title, meta]);
  const stage = el('div', { class: 'attach-viewer__stage' });
  // 0.9.18 N4：底部缩略图条收全部附件（≥2 条才出现）；非图片给类型小图标。
  const stripEntries = list.length >= 2 ? list.map((item, i) => ({ item, i })) : [];
  const strip = stripEntries.length
    ? el('div', { class: 'attach-viewer__strip' })
    : null;
  const stripButtons = [];
  if (strip) {
    for (const entry of stripEntries) {
      const picture = isImage(entry.item.mime);
      const thumb = el('button', {
        class: `attach-viewer__strip-item${picture ? '' : ' attach-viewer__strip-item--file'}`,
        type: 'button',
        'data-id': entry.item.id,
        title: entry.item.name,
        'aria-label': entry.item.name,
        on: {
          click: () => {
            at = entry.i;
            render();
          },
        },
      }, [
        picture
          ? el('img', {
            src: attachmentUrl(entry.item.id),
            alt: entry.item.name,
            loading: 'lazy',
          })
          : el('span', {
            class: 'attach-viewer__strip-icon',
            html: icon(attachmentTypeIcon(entry.item.mime)),
          }),
      ]);
      strip.append(thumb);
      stripButtons.push({ el: thumb, at: entry.i });
    }
  }
  const prevBtn = el('button', {
    class: 'attach-viewer__nav attach-viewer__nav--prev',
    type: 'button',
    'aria-label': t('view.attachmentPrev') || '上一张',
    html: icon('chevron-left', { size: 'sm' }) || '‹',
    on: { click: () => step(-1) },
  });
  const nextBtn = el('button', {
    class: 'attach-viewer__nav attach-viewer__nav--next',
    type: 'button',
    'aria-label': t('view.attachmentNext') || '下一张',
    html: icon('chevron-right', { size: 'sm' }) || '›',
    on: { click: () => step(1) },
  });
  const download = el('a', {
    class: 'btn btn--ghost attach-viewer__download',
    text: t('view.attachmentDownload'),
    href: '#',
    download: '',
  });
  const closeBtn = el('button', {
    class: 'icon-btn attach-viewer__close',
    type: 'button',
    'aria-label': t('view.attachmentClose'),
    title: t('common.closeEsc'),
    html: icon('close'),
    on: { click: () => close() },
  });

  const root = el('div', {
    class: 'attach-viewer',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': t('view.attachments'),
    tabindex: '-1',
  }, [
    el('div', { class: 'attach-viewer__bar' }, [
      info,
      counter,
      el('div', { class: 'attach-viewer__actions' }, [download, closeBtn]),
    ]),
    stage,
    ...(strip ? [strip] : []),
    prevBtn,
    nextBtn,
  ]);

  function step(delta) {
    // 0.9.14：序号按全部附件计，箭头也按全部附件走（含 PDF / 文本 / 视频）。
    const next = at + delta;
    if (next < 0 || next >= list.length) return;
    at = next;
    render();
  }

  /** 0.9.18 N4：当前项高亮对全部类型生效，并滚进可见区。 */
  function syncStrip(item, index) {
    if (!strip) return;
    let currentThumb = null;
    for (const entry of stripButtons) {
      const current = entry.at === index;
      entry.el.classList.toggle('attach-viewer__strip-item--current', current);
      if (current) currentThumb = entry.el;
    }
    // jsdom / 旧环境可能没有 scrollIntoView；有才调，测试里靠替身断言。
    if (currentThumb && typeof currentThumb.scrollIntoView === 'function') {
      currentThumb.scrollIntoView({ block: 'nearest', inline: 'center' });
    }
  }

  /** 0.9.15 任务 C（规格 1 §6.2）：舞台横滑翻页，与箭头共用 step()。 */
  let touchStart = null;
  function onTouchStart(event) {
    const point = event.touches && event.touches[0];
    if (!point) return;
    touchStart = { x: point.clientX, y: point.clientY };
  }
  function onTouchEnd(event) {
    const start = touchStart;
    touchStart = null;
    if (!start) return;
    const point = event.changedTouches && event.changedTouches[0];
    if (!point) return;
    const dx = point.clientX - start.x;
    const dy = point.clientY - start.y;
    if (Math.abs(dx) < 40) return;
    // 方向角须在水平 ±30° 内；纵向手势交给文本 / PDF 自己滚。
    if (Math.abs(dy) > Math.abs(dx) * Math.tan((30 * Math.PI) / 180)) return;
    step(dx < 0 ? 1 : -1);
  }
  stage.addEventListener('touchstart', onTouchStart, { passive: true });
  stage.addEventListener('touchend', onTouchEnd, { passive: true });
  stage.addEventListener('touchcancel', () => { touchStart = null; }, { passive: true });

  function render() {
    const item = list[at];
    if (!item) return close();
    const total = list.length;
    title.textContent = item.name;
    meta.textContent = formatBytes(item.bytes);
    // 0.9.15 任务 C（规格 1 §6.3）：徽标由调用方按 B 态传入；条目自带 storage 时也认。
    // 插在文件名与大小之间；文件名过长只裁 .attach-viewer__name，徽标保持可见。
    const isReadOnly = readOnly === true || item.storage === 'linked' || item.storage === 'folder';
    if (isReadOnly) {
      if (readonlyBadge.parentNode !== info) info.insertBefore(readonlyBadge, meta);
    } else if (readonlyBadge.parentNode) {
      readonlyBadge.remove();
    }
    syncStrip(item, at);
    download.href = attachmentUrl(item.id);
    download.setAttribute('download', item.name);
    const showNav = total > 1;
    prevBtn.hidden = !showNav;
    nextBtn.hidden = !showNav;
    counter.hidden = !showNav;
    if (showNav) {
      counter.textContent = `${at + 1}/${total}`;
      counter.setAttribute('aria-label', t('view.attachmentCounter', { index: at + 1, total }));
    } else {
      counter.textContent = '';
      counter.removeAttribute('aria-label');
    }
    stage.replaceChildren();
    if (isImage(item.mime)) {
      stage.append(el('img', {
        class: 'attach-viewer__image',
        src: attachmentUrl(item.id),
        alt: item.name,
      }));
      return;
    }
    // 0.9.1：视频走 <video> + Range（服务端 /raw 支持 206），拖动进度条按段取。
    if (isVideo(item.mime)) {
      const video = el('video', {
        class: 'attach-viewer__video',
        controls: true,
        preload: 'metadata',
        playsinline: true,
        src: attachmentUrl(item.id),
      });
      stage.append(video, el('p', { class: 'attach-viewer__hint', text: t('view.attachmentVideoHint') }));
      return;
    }
    if (item.mime === 'application/pdf') {
      stage.append(el('iframe', {
        class: 'attach-viewer__frame',
        src: attachmentUrl(item.id),
        title: item.name,
      }));
      return;
    }
    if (item.mime === 'text/plain') {
      const pre = el('pre', { class: 'attach-viewer__text' });
      const note = el('p', { class: 'attach-viewer__hint' });
      stage.append(note, pre);
      void fetch(attachmentUrl(item.id), { credentials: 'same-origin' })
        .then((res) => res.text())
        .then((text) => {
          pre.textContent = text.slice(0, TEXT_PREVIEW_BYTES);
          if (text.length > TEXT_PREVIEW_BYTES) note.textContent = t('view.attachmentTruncated');
        })
        .catch(() => {
          pre.textContent = '';
          note.textContent = t('error.network');
        });
      return;
    }
    stage.append(el('p', { class: 'attach-viewer__hint', text: t('view.attachmentDownload') }));
  }

  function onKeydown(event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      step(-1);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      step(1);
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
  render();
  root.focus();
  return { close, element: root };
}
