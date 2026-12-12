using ChatApp.Configuration;
using ChatApp.Controllers;
using ChatApp.Hubs;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.Extensions.Options;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Tokens;

namespace ChatApp.Startup;

public static class AuthenticationExtensions
{
    public static IServiceCollection AddJwtAuthentication(this IServiceCollection services, IConfiguration configuration)
    {
        services.AddOptions<JwtOptions>()
            .Bind(configuration.GetSection(JwtOptions.SectionName))
            .ValidateDataAnnotations()
            .ValidateOnStart();

        services.AddOptions<AuthCookieOptions>()
            .Bind(configuration.GetSection(AuthCookieOptions.SectionName));

        services.AddAuthentication(JwtBearerDefaults.AuthenticationScheme).AddJwtBearer();
        services.AddOptions<JwtBearerOptions>(JwtBearerDefaults.AuthenticationScheme)
            .Configure<IOptions<JwtOptions>>((options, jwtOptions) =>
            {
                var jwt = jwtOptions.Value;

                // Keep claim names as issued ("sub", "name") instead of mapping to long URIs.
                options.MapInboundClaims = false;
                options.TokenValidationParameters = new TokenValidationParameters
                {
                    ValidIssuer = jwt.Issuer,
                    ValidAudience = jwt.Audience,
                    IssuerSigningKey = jwt.CreateSigningKey(),
                    ValidAlgorithms = [SecurityAlgorithms.HmacSha256],
                    ClockSkew = TimeSpan.FromSeconds(30),
                    NameClaimType = JwtRegisteredClaimNames.Name,
                };
                options.Events = new JwtBearerEvents { OnMessageReceived = ReadTokenFromCookieOrQuery };
            });

        services.AddAuthorization();
        return services;
    }

    /// <summary>
    /// Token sources, in order: Authorization header (native clients; handled by the framework),
    /// <c>access_token</c> query string on the hub (WebSocket/SSE cannot send headers), then the
    /// httpOnly cookie (browsers).
    /// </summary>
    private static Task ReadTokenFromCookieOrQuery(MessageReceivedContext context)
    {
        var request = context.Request;

        if (request.Headers.Authorization.Count > 0)
            return Task.CompletedTask;

        if (request.Path.StartsWithSegments(ChatHub.Route)
            && request.Query.TryGetValue("access_token", out var queryToken)
            && !string.IsNullOrEmpty(queryToken))
        {
            context.Token = queryToken;
        }
        else if (request.Cookies.TryGetValue(AuthCookies.AccessToken, out var cookieToken))
        {
            context.Token = cookieToken;
        }

        return Task.CompletedTask;
    }
}
