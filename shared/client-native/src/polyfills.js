// React Native has no Web Crypto. The noble crypto libraries only need a secure random source,
// which expo-crypto provides from the phone's OS (SecRandomCopyBytes / SecureRandom).
import * as ExpoCrypto from 'expo-crypto';

if (!globalThis.crypto) globalThis.crypto = {};
if (!globalThis.crypto.getRandomValues) {
  globalThis.crypto.getRandomValues = (arr) => ExpoCrypto.getRandomValues(arr);
}
