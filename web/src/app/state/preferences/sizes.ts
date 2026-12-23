const MIB = 1024 * 1024;

/** A size in bytes. */
export const sizeOf = (mib: number): number => Math.round(mib * MIB);

/** A size in MiB, as it was typed: a number of bytes is whole, of MiB mostly not. */
export const mibOf = (size: number): number => Math.round((size / MIB) * 1e4) / 1e4;
