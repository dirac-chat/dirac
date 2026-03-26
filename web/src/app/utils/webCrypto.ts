type CryptoWithWebkitSubtle = Crypto & {
  webkitSubtle?: SubtleCrypto;
};

export const SECURE_WEB_CRYPTO_ERROR =
  'Recovery requires a secure browser context. Use HTTPS for custom local domains, or access the app via localhost/127.0.0.1.';

export const hasSecureWebCrypto = (): boolean => {
  if (typeof window === 'undefined' || !window.isSecureContext) {
    return false;
  }

  const crypto = window.crypto as CryptoWithWebkitSubtle | undefined;
  return !!(crypto?.subtle ?? crypto?.webkitSubtle);
};

export const assertSecureWebCrypto = (): void => {
  if (!hasSecureWebCrypto()) {
    throw new Error(SECURE_WEB_CRYPTO_ERROR);
  }
};
