using Orvyx.Models.DTOs;

namespace Orvyx.Services.Interfaces;

public interface IBackupService
{
    /// <exception cref="Common.NotFoundException">The user has no backup.</exception>
    Task<BackupResponse> GetAsync(Guid userId, CancellationToken cancellationToken);

    /// <summary>Creates the backup, or replaces its key check and deletes all its records.</summary>
    Task PutAsync(Guid userId, string keyCheck, CancellationToken cancellationToken);

    Task DeleteAsync(Guid userId, CancellationToken cancellationToken);

    /// <exception cref="Common.NotFoundException">The user has no backup.</exception>
    Task AddRecordsAsync(Guid userId, IReadOnlyList<string> records, CancellationToken cancellationToken);

    Task<BackupRecordsPage> GetRecordsAsync(Guid userId, long after, int limit, CancellationToken cancellationToken);
}
