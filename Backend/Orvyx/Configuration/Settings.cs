using System.ComponentModel.DataAnnotations;
using System.Text;
using Microsoft.IdentityModel.Tokens;

namespace Orvyx.Configuration;

public sealed class JwtOptions
{
    public const string SectionName = "Jwt";

    /// <summary>HMAC-SHA256 signing key. Supply via user-secrets / environment, never appsettings.</summary>
    [Required, MinLength(32)]
    public string SecretKey { get; init; } = string.Empty;

    [Required]
    public string Issuer { get; init; } = string.Empty;

    [Required]
    public string Audience { get; init; } = string.Empty;

    [Range(typeof(TimeSpan), "00:01:00", "01:00:00")]
    public TimeSpan AccessTokenLifetime { get; init; } = TimeSpan.FromMinutes(15);

    [Range(typeof(TimeSpan), "01:00:00", "90.00:00:00")]
    public TimeSpan RefreshTokenLifetime { get; init; } = TimeSpan.FromDays(14);

    /// <summary>Lifetime of refresh tokens issued without "Keep me signed in" (sliding, like the persistent one).</summary>
    [Range(typeof(TimeSpan), "01:00:00", "30.00:00:00")]
    public TimeSpan SessionRefreshTokenLifetime { get; init; } = TimeSpan.FromHours(12);

    public SymmetricSecurityKey CreateSigningKey() => new(Encoding.UTF8.GetBytes(SecretKey));
}

public sealed class AuthCookieOptions
{
    public const string SectionName = "AuthCookies";

    /// <summary>
    /// Strict works when the frontend and API share a site (e.g. app.example.com + api.example.com,
    /// or localhost:5173 + localhost:5248). Only relax this together with CSRF protection.
    /// </summary>
    public SameSiteMode SameSite { get; init; } = SameSiteMode.Strict;
}

public sealed class FrontendCorsOptions
{
    public const string SectionName = "Cors";

    /// <summary>Exact origins (scheme://host[:port]) allowed to call the API with credentials.</summary>
    public string[] AllowedOrigins { get; init; } = [];
}

public sealed class CloudinaryOptions
{
    public const string SectionName = "Cloudinary";

    public string CloudName { get; init; } = string.Empty;
    public string ApiKey { get; init; } = string.Empty;
    public string ApiSecret { get; init; } = string.Empty;
    public string RootFolder { get; init; } = "orvyx";

    public bool IsConfigured =>
        !string.IsNullOrWhiteSpace(CloudName)
        && !string.IsNullOrWhiteSpace(ApiKey)
        && !string.IsNullOrWhiteSpace(ApiSecret);
}

public sealed class RateLimitingOptions
{
    public const string SectionName = "RateLimiting";

    /// <summary>Login/register/refresh attempts per client IP per window.</summary>
    [Range(1, 100_000)]
    public int AuthPermitLimit { get; init; } = 10;

    /// <summary>Prekey bundle fetches per user per window (each fetch consumes a one-time prekey).</summary>
    [Range(1, 100_000)]
    public int PrekeyFetchPermitLimit { get; init; } = 30;

    /// <summary>Resend-request calls (create, list, mark unavailable, delete) per user per window.</summary>
    [Range(1, 100_000)]
    public int ResendPermitLimit { get; init; } = 600;

    /// <summary>Backup calls (status, put, delete, upload, restore pages) per user per window.</summary>
    [Range(1, 100_000)]
    public int BackupPermitLimit { get; init; } = 600;

    /// <summary>All other API requests per user (or IP when anonymous) per window.</summary>
    [Range(1, 1_000_000)]
    public int GlobalPermitLimit { get; init; } = 300;

    [Range(typeof(TimeSpan), "00:00:01", "01:00:00")]
    public TimeSpan Window { get; init; } = TimeSpan.FromMinutes(1);
}

public sealed class DatabaseOptions
{
    [Required(ErrorMessage =
        "ConnectionStrings:DefaultConnection is not configured. Set it with 'dotnet user-secrets' or the " +
        "ConnectionStrings__DefaultConnection environment variable.")]
    public string ConnectionString { get; set; } = string.Empty;
}
