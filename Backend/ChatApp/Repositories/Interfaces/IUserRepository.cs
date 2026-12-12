using ChatApp.Models.DTOs;
using ChatApp.Models.Entities;

namespace ChatApp.Repositories.Interfaces;

public interface IUserRepository
{
    /// <summary>Tracked: changes are saved by <see cref="IUnitOfWork.SaveChangesAsync"/>.</summary>
    Task<User?> GetForUpdateAsync(Guid id, CancellationToken cancellationToken);

    Task<User?> GetByEmailAsync(string normalizedEmail, CancellationToken cancellationToken);
    Task<UserProfileResponse?> GetProfileAsync(Guid id, CancellationToken cancellationToken);
    Task<UserSummaryResponse?> GetSummaryAsync(Guid id, CancellationToken cancellationToken);
    Task<IReadOnlyList<UserSummaryResponse>> GetSummariesAsync(IReadOnlyCollection<Guid> ids, CancellationToken cancellationToken);
    Task<bool> ExistsAsync(Guid id, CancellationToken cancellationToken);
    Task<bool> EmailExistsAsync(string normalizedEmail, CancellationToken cancellationToken);

    /// <summary>Users whose name contains <paramref name="term"/> or whose email equals it.</summary>
    Task<IReadOnlyList<UserSummaryResponse>> SearchAsync(
        string term, Guid excludeUserId, int limit, CancellationToken cancellationToken);

    void Add(User user);
}
