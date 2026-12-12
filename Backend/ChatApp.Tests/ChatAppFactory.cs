using ChatApp.Data;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Npgsql;

[assembly: AssemblyFixture(typeof(ChatApp.Tests.ChatAppFactory))]

namespace ChatApp.Tests;

/// <summary>
/// Hosts the API in memory against a dedicated <c>chatapp_test</c> database, recreated from the
/// migrations once per test run. The connection comes from <c>ChatAppTests:ConnectionString</c> or,
/// by default, the app's <c>ConnectionStrings:MigrationConnection</c> user-secret (owner role).
/// </summary>
public sealed class ChatAppFactory : WebApplicationFactory<Program>, IAsyncLifetime
{
    public static readonly string ConnectionString = BuildConnectionString();

    public async ValueTask InitializeAsync()
    {
        var options = new DbContextOptionsBuilder<AppDbContext>();
        AppDbContext.ConfigureProvider(options, ConnectionString);

        await using var db = new AppDbContext(options.Options);
        await db.Database.EnsureDeletedAsync();
        await db.Database.MigrateAsync();
    }

    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
        builder.UseEnvironment("Development");
        builder.ConfigureAppConfiguration(config => config.AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["ConnectionStrings:DefaultConnection"] = ConnectionString,
            ["RateLimiting:AuthPermitLimit"] = "100000",
            ["RateLimiting:PrekeyFetchPermitLimit"] = "100000",
            ["RateLimiting:GlobalPermitLimit"] = "100000",
            // Quiet test output: app info logs, and body-size warnings that only TestServer emits.
            ["Logging:LogLevel:ChatApp"] = "Warning",
            ["Logging:LogLevel:Microsoft.AspNetCore.Routing.EndpointRoutingMiddleware"] = "Error",
            ["Logging:LogLevel:Microsoft.AspNetCore.Mvc.Filters.RequestSizeLimitFilter"] = "Error",
        }));
    }

    private static string BuildConnectionString()
    {
        var configuration = new ConfigurationBuilder()
            .AddUserSecrets<Program>(optional: true)
            .AddEnvironmentVariables()
            .Build();

        var baseConnection = configuration["ChatAppTests:ConnectionString"]
                             ?? configuration.GetConnectionString("MigrationConnection")
                             ?? throw new InvalidOperationException(
                                 "Integration tests need ChatAppTests:ConnectionString or " +
                                 "ConnectionStrings:MigrationConnection (a role allowed to create databases).");

        return new NpgsqlConnectionStringBuilder(baseConnection) { Database = "chatapp_test" }.ConnectionString;
    }
}
