import { CryptoApi } from 'matrix-js-sdk/lib/crypto-api';

const getDeviceVerificationStatus = async (api: CryptoApi, userId: string, deviceId: string) =>
  api.getDeviceVerificationStatus(userId, deviceId);

export const verifiedDevice = async (
  api: CryptoApi,
  userId: string,
  deviceId: string
): Promise<boolean | null> => {
  const status = await getDeviceVerificationStatus(api, userId, deviceId);

  if (!status) return null;

  return status.localVerified || status.signedByOwner;
};

export const verifiedCurrentDevice = async (
  api: CryptoApi,
  userId: string,
  deviceId: string
): Promise<boolean | null> => {
  const status = await getDeviceVerificationStatus(api, userId, deviceId);

  if (!status) return null;

  return status.crossSigningVerified;
};
