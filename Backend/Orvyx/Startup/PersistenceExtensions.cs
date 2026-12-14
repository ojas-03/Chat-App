using Orvyx.Configuration;
using Orvyx.Data;
using Orvyx.Repositories;
using Orvyx.Repositories.Interfaces;
using Microsoft.Extensions.Options;

namespace Orvyx.Startup;

public static class PersistenceExtensions
{
    public static IServiceCollection AddPersistence(this IServiceCollection services)
    {
        services.AddOptions<DatabaseOptions>()
            .Configure<IConfiguration>((options, configuration) =>
                options.ConnectionString = configuration.GetConnectionString("DefaultConnection") ?? string.Empty)
            .ValidateDataAnnotations()
            .ValidateOnStart();

        services.AddSingleton<TimestampsInterceptor>();
        services.AddDbContext<AppDbContext>((serviceProvider, options) =>
        {
            var connectionString = serviceProvider.GetRequiredService<IOptions<DatabaseOptions>>().Value.ConnectionString;
            AppDbContext.ConfigureProvider(options, connectionString)
                .AddInterceptors(serviceProvider.GetRequiredService<TimestampsInterceptor>());
        });

        services.AddScoped<IUnitOfWork, UnitOfWork>();
        services.AddScoped<IUserRepository, UserRepository>();
        services.AddScoped<IMessageRepository, MessageRepository>();
        services.AddScoped<IRefreshTokenRepository, RefreshTokenRepository>();
        services.AddScoped<IPrekeyRepository, PrekeyRepository>();
        services.AddScoped<IResendRequestRepository, ResendRequestRepository>();
        services.AddScoped<IBackupRepository, BackupRepository>();

        return services;
    }
}
