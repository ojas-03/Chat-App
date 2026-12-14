using System.Security.Cryptography;
using Microsoft.AspNetCore.WebUtilities;

namespace Orvyx.Common;

public static class IdentityFingerprint
{
    private const int Length = 16;

    /// <summary>
    /// Fingerprint of a base64url identity public key: the first 16 bytes of its SHA-256, base64url
    /// without padding (22 characters). Clients put it in the envelope's <c>to</c> field.
    /// </summary>
    public static string Of(string identityPublicKeyB64u)
    {
        var key = WebEncoders.Base64UrlDecode(identityPublicKeyB64u);
        return WebEncoders.Base64UrlEncode(SHA256.HashData(key).AsSpan(0, Length));
    }
}
