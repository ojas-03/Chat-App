using Orvyx.Services.Interfaces;

namespace Orvyx.Controllers;

/// <summary>httpOnly cookies used by browser clients (native clients use the Authorization header).</summary>
public static class AuthCookies
{
    public const string AccessToken = "orvyx_access_token";
    public const string RefreshToken = "orvyx_refresh_token";

    /// <summary>The refresh cookie is only sent to auth endpoints, never to the rest of the API.</summary>
    public const string RefreshTokenPath = "/api/auth";

    /// <summary>
    /// Without "Keep me signed in" both cookies are browser-session cookies (no Expires), so closing
    /// the browser ends the session; the server still caps the refresh token's lifetime.
    /// </summary>
    public static void Write(HttpResponse response, AuthResult result, SameSiteMode sameSite)
    {
        response.Cookies.Append(AccessToken, result.AccessToken,
            Options("/", sameSite, result.Persistent ? result.AccessTokenExpiresAt : null));
        response.Cookies.Append(RefreshToken, result.RefreshToken,
            Options(RefreshTokenPath, sameSite, result.Persistent ? result.RefreshTokenExpiresAt : null));
    }

    public static void Clear(HttpResponse response, SameSiteMode sameSite)
    {
        response.Cookies.Delete(AccessToken, Options("/", sameSite, expires: null));
        response.Cookies.Delete(RefreshToken, Options(RefreshTokenPath, sameSite, expires: null));
    }

    private static CookieOptions Options(string path, SameSiteMode sameSite, DateTime? expires) => new()
    {
        HttpOnly = true,
        Secure = true,
        SameSite = sameSite,
        Path = path,
        Expires = expires,
        IsEssential = true,
    };
}
