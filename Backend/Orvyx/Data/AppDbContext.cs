using Orvyx.Models.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;

namespace Orvyx.Data;

public sealed class AppDbContext(DbContextOptions<AppDbContext> options) : DbContext(options)
{
    public const string Schema = "orvyx";

    public DbSet<User> Users => Set<User>();
    public DbSet<Message> Messages => Set<Message>();
    public DbSet<ResendRequest> ResendRequests => Set<ResendRequest>();
    public DbSet<Backup> Backups => Set<Backup>();
    public DbSet<BackupRecord> BackupRecords => Set<BackupRecord>();
    public DbSet<RefreshToken> RefreshTokens => Set<RefreshToken>();
    public DbSet<PrekeyBundle> PrekeyBundles => Set<PrekeyBundle>();
    public DbSet<OneTimePrekey> OneTimePrekeys => Set<OneTimePrekey>();
    public DbSet<DeviceToken> DeviceTokens => Set<DeviceToken>();
    public DbSet<CallSession> CallSessions => Set<CallSession>();
    public DbSet<CallParticipant> CallParticipants => Set<CallParticipant>();

    /// <summary>Provider setup shared by the app and by design-time tooling (migrations).</summary>
    public static DbContextOptionsBuilder ConfigureProvider(DbContextOptionsBuilder options, string connectionString) =>
        options
            .UseNpgsql(connectionString, npgsql =>
            {
                npgsql.MigrationsHistoryTable("__ef_migrations_history", Schema);
                npgsql.EnableRetryOnFailure();
            })
            .UseSnakeCaseNamingConvention()
            // Failed commands surface as exceptions (e.g. unique violations become 409s); real failures
            // are logged once by the global exception handler, so EF need not log them as errors too.
            .ConfigureWarnings(warnings => warnings.Log(
                (CoreEventId.SaveChangesFailed, LogLevel.Information),
                (RelationalEventId.CommandError, LogLevel.Information)));

    protected override void OnModelCreating(ModelBuilder modelBuilder)
    {
        modelBuilder.HasDefaultSchema(Schema);
        modelBuilder.HasPostgresExtension("pg_trgm");
        modelBuilder.ApplyConfigurationsFromAssembly(typeof(AppDbContext).Assembly);
    }
}
