let muted = localStorage.getItem('muted') === '1';

export const isMuted = () => muted;

export function setMuted(m: boolean) {
  muted = m;
  localStorage.setItem('muted', m ? '1' : '0');
  if (m && 'speechSynthesis' in window) speechSynthesis.cancel();
}

export function speak(text: string, interrupt = false) {
  if (muted || !('speechSynthesis' in window)) return;
  if (interrupt) speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.rate = 1.05;
  speechSynthesis.speak(u);
}

/** iOS only allows speech after a user gesture. Call this from a tap handler. */
export function unlockVoice() {
  if (!('speechSynthesis' in window)) return;
  const u = new SpeechSynthesisUtterance(' ');
  u.volume = 0;
  speechSynthesis.speak(u);
}
