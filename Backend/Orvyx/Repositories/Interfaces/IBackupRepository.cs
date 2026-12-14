using Orvyx.Models.Entities;

namespace Orvyx.Repositories.Interfaces;

public sealed record BackupSummary(byte[] KeyCheck, long RecordCount);

public interface IBackupRepository
{
    /// <summary>Tracked, so changes are committed by the unit of work.</summary>
    Task<Backup?> FindAsync(Guid userId, CancellationToken cancellationToken);

    void Add(Backup backup);

    void AddRecords(IEnumerable<BackupRecord> records);

    Task<bool> ExistsAsync(Guid userId, CancellationToken cancellationToken);

    Task<BackupSummary?> GetSummaryAsync(Guid userId, CancellationToken cancellationToken);

    /// <summary>Records with id greater than <paramref name="after"/>, ascending.</summary>
    Task<IReadOnlyList<BackupRecord>> GetRecordsAsync(
        Guid userId, long after, int limit, CancellationToken cancellationToken);

    /// <summary>Executes immediately.</summary>
    Task DeleteRecordsAsync(Guid userId, CancellationToken cancellationToken);

    /// <summary>Executes immediately; the records go with the backup.</summary>
    Task DeleteAsync(Guid userId, CancellationToken cancellationToken);
}
