export function needsPasteConfirmation(text: string) {
  return /[\r\n]/.test(text);
}
