import crypto from 'crypto';

/**
 * RFC 6238 standard TOTP implementation using native Node.js crypto.
 * No external dependencies required.
 */
export class TotpGenerator {
  private static readonly BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

  /**
   * Decode base32 string into Buffer.
   */
  static base32Decode(base32: string): Buffer {
    const cleaned = base32.toUpperCase().replace(/[\s=-]/g, '');
    let bits = 0;
    let value = 0;
    const bytes: number[] = [];

    for (let i = 0; i < cleaned.length; i++) {
      const idx = this.BASE32_ALPHABET.indexOf(cleaned[i]);
      if (idx === -1) continue;

      value = (value << 5) | idx;
      bits += 5;

      if (bits >= 8) {
        bytes.push((value >>> (bits - 8)) & 255);
        bits -= 8;
      }
    }

    return Buffer.from(bytes);
  }

  /**
   * Generate 6-digit TOTP code for the given secret at timestamp.
   * @param secret Base32 secret key
   * @param timeMs Optional unix timestamp in ms (defaults to Date.now())
   * @param periodSec Interval window in seconds (default 30)
   */
  static generate(secret: string, timeMs: number = Date.now(), periodSec: number = 30): string {
    const key = this.base32Decode(secret);
    const counter = Math.max(0, Math.floor(timeMs / 1000 / periodSec));

    // 8-byte counter buffer in big-endian
    const counterBuf = Buffer.alloc(8);
    counterBuf.writeBigUInt64BE(BigInt(counter), 0);

    const hmac = crypto.createHmac('sha1', key).update(counterBuf).digest();
    const offset = hmac[hmac.length - 1] & 0x0f;

    const binary =
      ((hmac[offset] & 0x7f) << 24) |
      ((hmac[offset + 1] & 0xff) << 16) |
      ((hmac[offset + 2] & 0xff) << 8) |
      (hmac[offset + 3] & 0xff);

    const otp = binary % 1_000_000;
    return otp.toString().padStart(6, '0');
  }

  /**
   * Verify TOTP token within current or adjacent time window (drift tolerance ±1 step).
   */
  static verify(token: string, secret: string, timeMs: number = Date.now()): boolean {
    const cleanToken = token.trim();
    for (let drift = -1; drift <= 1; drift++) {
      const expected = this.generate(secret, timeMs + drift * 30 * 1000);
      if (cleanToken === expected) return true;
    }
    return false;
  }
}
