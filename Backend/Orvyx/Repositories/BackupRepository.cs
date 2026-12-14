using Orvyx.Data;
using Orvyx.Models.Entities;
using Orvyx.Repositories.Interfaces;
using Microsoft.EntityFrameworkCore;

namespace Orvyx.Repositories;

public sealed class BackupRepository(AppDbContext dbContext) : IBackupRepository
{
    public Task<Backup?> FindAsync(Guid userId, CancellationToken cancellationToken) =>
        dbContext.Backups.FirstOrDefaultAsync(b => b.UserId == userId, cancellationToken);

    public void Add(Backup backup) => dbContext.Backups.Add(backup);

    public void AddRecords(IEnumerable<BackupRecord> records) => dbContext.BackupRecords.AddRange(records);

    public Task<bool> ExistsAsync(Guid userId, CancellationToken cancellationToken) =>
        dbContext.Backups.AsNoTracking().AnyAsync(b => b.UserId == userId, cancellationToken);

    public Task<BackupSummary?> GetSummaryAsync(Guid userId, CancellationToken cancellationToken) =>
        dbContext.Backups.AsNoTracking()
            .Where(b => b.UserId == userId)
            .Select(b => new BackupSummary(
                b.KeyCheck, dbContext.BackupRecords.LongCount(r => r.UserId == userId)))
            .FirstOrDefaultAsync(cancellationToken);

    public async Task<IReadOnlyList<BackupRecord>> GetRecordsAsync(
        Guid userId, long after, int limit, CancellationToken cancellationToken) =>
        await dbContext.BackupRecords.AsNoTracking()
            .Where(r => r.UserId == userId && r.Id > after)
            .OrderBy(r => r.Id)
            .Take(limit)
            .ToListAsync(cancellationToken);

    public Task DeleteRecordsAsync(Guid userId, CancellationToken cancellationToken) =>
        dbContext.BackupRecords.Where(r => r.UserId == userId).ExecuteDeleteAsync(cancellationToken);

    public Task DeleteAsync(Guid userId, CancellationToken cancellationToken) =>
        dbContext.Backups.Where(b => b.UserId == userId).ExecuteDeleteAsync(cancellationToken);
}
