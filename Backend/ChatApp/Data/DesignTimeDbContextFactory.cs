using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Design;

namespace ChatApp.Data;

/// <summary>
/// Used by <c>dotnet ef</c>. Migrations run as the schema-owner role
/// (<c>ConnectionStrings:MigrationConnection</c>); the app itself connects as a role that can only
/// read and write rows.
/// </summary>
public sealed class DesignTimeDbContextFactory : IDesignTimeDbContextFactory<AppDbContext>
{
    public AppDbContext CreateDbContext(string[] args)
    {
        var configuration = new ConfigurationBuilder()
            .SetBasePath(Directory.GetCurrentDirectory())
            .AddJsonFile("appsettings.json", optional: true)
            .AddUserSecrets<DesignTimeDbContextFactory>(optional: true)
            .AddEnvironmentVariables()
            .Build();

        var connectionString = configuration.GetConnectionString("MigrationConnection");
        if (string.IsNullOrWhiteSpace(connectionString))
        {
            throw new InvalidOperationException(
                "Set ConnectionStrings:MigrationConnection (the database owner role) to run migrations.");
        }

        var options = new DbContextOptionsBuilder<AppDbContext>();
        AppDbContext.ConfigureProvider(options, connectionString);
        return new AppDbContext(options.Options);
    }
}
