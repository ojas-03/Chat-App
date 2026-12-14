using Orvyx.Configuration;
using Orvyx.Hubs;
using Orvyx.Services;
using Orvyx.Services.Interfaces;
using Microsoft.AspNetCore.Cors.Infrastructure;
using Microsoft.AspNetCore.SignalR;
using Microsoft.Extensions.Options;

namespace Orvyx.Startup;

public static class ApplicationExtensions
{
    public const string FrontendCorsPolicy = "Frontend";

    public static IServiceCollection AddApplicationServices(
        this IServiceCollection services, IConfiguration configuration, IHostEnvironment environment)
    {
        services.AddSingleton(TimeProvider.System);

        services.AddScoped<IAuthService, AuthService>();
        services.AddScoped<IUserService, UserService>();
        services.AddScoped<IMessageService, MessageService>();
        services.AddScoped<IKeyService, KeyService>();
        services.AddScoped<IResendService, ResendService>();
        services.AddScoped<IBackupService, BackupService>();
        services.AddSingleton<ITokenService, JwtTokenService>();
        services.AddSingleton<IPasswordHasher, BCryptPasswordHasher>();
        services.AddSingleton<IImageStorage, CloudinaryImageStorage>();
        services.AddSingleton<IPresenceTracker, InMemoryPresenceTracker>();
        services.AddSingleton<IChatNotifier, SignalRChatNotifier>();
        services.AddSingleton<IUserIdProvider, SubjectUserIdProvider>();

        services.AddOptions<CloudinaryOptions>()
            .Bind(configuration.GetSection(CloudinaryOptions.SectionName))
            .Validate(options => environment.IsDevelopment() || options.IsConfigured,
                "Cloudinary:CloudName, ApiKey and ApiSecret must be configured outside Development.")
            .ValidateOnStart();

        return services;
    }

    public static IServiceCollection AddFrontendCors(this IServiceCollection services, IConfiguration configuration)
    {
        services.AddOptions<FrontendCorsOptions>()
            .Bind(configuration.GetSection(FrontendCorsOptions.SectionName))
            .Validate(options => options.AllowedOrigins.All(IsOrigin),
                "Cors:AllowedOrigins entries must be absolute origins such as https://app.example.com.")
            .ValidateOnStart();

        services.AddCors();
        services.AddOptions<CorsOptions>()
            .Configure<IOptions<FrontendCorsOptions>>((cors, frontend) =>
                cors.AddPolicy(FrontendCorsPolicy, policy => policy
                    .WithOrigins(frontend.Value.AllowedOrigins)
                    .AllowAnyHeader()
                    .AllowAnyMethod()
                    .AllowCredentials()));

        return services;
    }

    private static bool IsOrigin(string value) =>
        Uri.TryCreate(value, UriKind.Absolute, out var uri)
        && uri.Scheme is "http" or "https"
        && uri.PathAndQuery == "/"
        && !value.EndsWith('/');
}
