using ChatApp.Services.Interfaces;

namespace ChatApp.Controllers;

/// <summary>httpOnly cookies used by browser clients (native clients use the Authorization header).</summary>
public static class AuthCookies
{
    public const string AccessToken = "chatapp_access_token";
    public const string RefreshToken = "chatapp_refresh_token";

    /// <summary>The refresh cookie is only sent to auth endpoints, never to the rest of the API.</summary>
    public const string RefreshTokenPath = "/api/auth";

    public static void Write(HttpResponse response, AuthResult result, SameSiteMode sameSite)
    {
        response.Cookies.Append(AccessToken, result.AccessToken, Options("/", sameSite, result.AccessTokenExpiresAt));
        response.Cookies.Append(RefreshToken, result.RefreshToken,
            Options(RefreshTokenPath, sameSite, result.RefreshTokenExpiresAt));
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
