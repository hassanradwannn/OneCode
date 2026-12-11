import { useLayoutEffect, type RefObject } from 'react';

export function useComposerHeight(input: RefObject<HTMLTextAreaElement | null>, draft: string, view: string): void {
  useLayoutEffect(() => {
    const textarea = input.current;
    if (textarea) resizeInput(textarea);
  }, [input, draft, view]);
  useLayoutEffect(() => {
    const textarea = input.current;
    if (!textarea) return;
    let width = textarea.offsetWidth;
    const observer = new ResizeObserver(() => {
      const nextWidth = textarea.offsetWidth;
      if (nextWidth === width) return;
      width = nextWidth;
      resizeInput(textarea);
    });
    observer.observe(textarea);
    return () => observer.disconnect();
  }, [input, view]);
}

function resizeInput(textarea: HTMLTextAreaElement): void {
  textarea.style.height = 'auto';
  if (textarea.value) textarea.style.height = `${textarea.scrollHeight}px`;
}

export function installRemoteViewport(): () => void {
  const viewport = window.visualViewport;
  const root = document.documentElement;
  let layoutWidth = window.innerWidth;
  let restingHeight = viewport?.height ?? window.innerHeight;
  let keyboard = false;
  const fit = () => {
    const height = viewport?.height ?? window.innerHeight;
    const typing = document.activeElement instanceof HTMLTextAreaElement && !!document.activeElement.closest('.composer');
    if (layoutWidth !== window.innerWidth) {
      layoutWidth = window.innerWidth;
      restingHeight = Math.max(height, window.innerHeight);
      keyboard = false;
    }
    // A tap can move focus before the keyboard starts closing. Keep the toolbar
    // in the same layout until the viewport itself recovers.
    const occluded = Math.max(restingHeight, window.innerHeight) - height;
    keyboard = (typing || keyboard) && (viewport?.scale ?? 1) === 1 && occluded > 120;
    if (!typing && !keyboard) restingHeight = Math.max(restingHeight, height);
    root.style.setProperty('--remote-viewport-height', `${height}px`);
    root.style.setProperty('--remote-viewport-top', `${viewport?.offsetTop ?? 0}px`);
    root.dataset.remoteKeyboard = String(keyboard);
  };
  const focusChanged = () => queueMicrotask(fit);
  fit();
  viewport?.addEventListener('resize', fit);
  viewport?.addEventListener('scroll', fit);
  window.addEventListener('resize', fit);
  document.addEventListener('focusin', focusChanged);
  document.addEventListener('focusout', focusChanged);
  return () => {
    viewport?.removeEventListener('resize', fit);
    viewport?.removeEventListener('scroll', fit);
    window.removeEventListener('resize', fit);
    document.removeEventListener('focusin', focusChanged);
    document.removeEventListener('focusout', focusChanged);
  };
}
