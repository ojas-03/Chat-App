using System.Threading.RateLimiting;
using Orvyx.Configuration;
using Orvyx.Hubs;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.Extensions.Options;
using Microsoft.IdentityModel.JsonWebTokens;

namespace Orvyx.Startup;

public static class RateLimitPolicies
{
    public const string Auth = "auth";
    public const string PrekeyFetch = "prekey-fetch";
    public const string Resend = "resend";
    public const string Backup = "backup";
}

public static class RateLimitingExtensions
{
    // Note: behind a reverse proxy, RemoteIpAddress is the proxy's address until forwarded
    // headers are configured (deployment step).
    public static IServiceCollection AddApiRateLimiting(this IServiceCollection services, IConfiguration configuration)
    {
        services.AddOptions<RateLimitingOptions>()
            .Bind(configuration.GetSection(RateLimitingOptions.SectionName))
            .ValidateDataAnnotations()
            .ValidateOnStart();

        services.AddRateLimiter(_ => { });
        services.AddOptions<RateLimiterOptions>()
            .Configure<IOptions<RateLimitingOptions>>((options, settings) =>
            {
                var limits = settings.Value;
                options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
                options.OnRejected = WriteRejectionAsync;

                options.AddPolicy(RateLimitPolicies.Auth, http =>
                    FixedWindow($"auth:{ClientIp(http)}", limits.AuthPermitLimit, limits.Window));

                options.AddPolicy(RateLimitPolicies.PrekeyFetch, http =>
                    FixedWindow($"prekey:{ClientKey(http)}", limits.PrekeyFetchPermitLimit, limits.Window));

                options.AddPolicy(RateLimitPolicies.Resend, http =>
                    FixedWindow($"resend:{ClientKey(http)}", limits.ResendPermitLimit, limits.Window));

                options.AddPolicy(RateLimitPolicies.Backup, http =>
                    FixedWindow($"backup:{ClientKey(http)}", limits.BackupPermitLimit, limits.Window));

                options.GlobalLimiter = PartitionedRateLimiter.Create<HttpContext, string>(http =>
                    http.Request.Path.StartsWithSegments(ChatHub.Route) || http.Request.Path.StartsWithSegments("/health")
                    || http.Request.Path.StartsWithSegments(ResendRequestsPath) // governed by its own policy
                    || http.Request.Path.StartsWithSegments(BackupPath) // governed by its own policy
                        ? RateLimitPartition.GetNoLimiter("unlimited")
                        : FixedWindow($"global:{ClientKey(http)}", limits.GlobalPermitLimit, limits.Window));
            });

        return services;
    }

    private const string ResendRequestsPath = "/api/messages/resend-requests";
    private const string BackupPath = "/api/backup";

    private static RateLimitPartition<string> FixedWindow(string key, int permitLimit, TimeSpan window) =>
        RateLimitPartition.GetFixedWindowLimiter(key, _ => new FixedWindowRateLimiterOptions
        {
            PermitLimit = permitLimit,
            Window = window,
            QueueLimit = 0,
        });

    private static string ClientIp(HttpContext http) => http.Connection.RemoteIpAddress?.ToString() ?? "unknown";

    private static string ClientKey(HttpContext http) =>
        http.User.FindFirst(JwtRegisteredClaimNames.Sub)?.Value is { } userId ? $"user:{userId}" : $"ip:{ClientIp(http)}";

    private static async ValueTask WriteRejectionAsync(OnRejectedContext context, CancellationToken cancellationToken)
    {
        if (context.Lease.TryGetMetadata(MetadataName.RetryAfter, out var retryAfter))
            context.HttpContext.Response.Headers.RetryAfter = ((int)Math.Ceiling(retryAfter.TotalSeconds)).ToString();

        var problemDetails = context.HttpContext.RequestServices.GetRequiredService<IProblemDetailsService>();
        await problemDetails.WriteAsync(new ProblemDetailsContext
        {
            HttpContext = context.HttpContext,
            ProblemDetails = new ProblemDetails
            {
                Status = StatusCodes.Status429TooManyRequests,
                Title = "Too Many Requests",
                Detail = "Too many requests. Please wait and try again.",
            },
        });
    }
}
