using ChatApp.Data;
using ChatApp.Models.DTOs;
using ChatApp.Models.Entities;
using ChatApp.Repositories.Interfaces;
using Microsoft.EntityFrameworkCore;

namespace ChatApp.Repositories;

public sealed class UserRepository(AppDbContext dbContext) : IUserRepository
{
    private IQueryable<User> Users => dbContext.Users.AsNoTracking();

    public Task<User?> GetForUpdateAsync(Guid id, CancellationToken cancellationToken) =>
        dbContext.Users.FirstOrDefaultAsync(u => u.Id == id, cancellationToken);

    public Task<User?> GetByEmailAsync(string normalizedEmail, CancellationToken cancellationToken) =>
        Users.FirstOrDefaultAsync(u => u.Email == normalizedEmail, cancellationToken);

    public Task<UserProfileResponse?> GetProfileAsync(Guid id, CancellationToken cancellationToken) =>
        Users.Where(u => u.Id == id)
            .Select(u => new UserProfileResponse(u.Id, u.Email, u.FullName, u.ProfilePicUrl, u.CreatedAt))
            .FirstOrDefaultAsync(cancellationToken);

    public Task<UserSummaryResponse?> GetSummaryAsync(Guid id, CancellationToken cancellationToken) =>
        Users.Where(u => u.Id == id)
            .Select(u => new UserSummaryResponse(u.Id, u.FullName, u.ProfilePicUrl))
            .FirstOrDefaultAsync(cancellationToken);

    public async Task<IReadOnlyList<UserSummaryResponse>> GetSummariesAsync(
        IReadOnlyCollection<Guid> ids, CancellationToken cancellationToken) =>
        await Users.Where(u => ids.Contains(u.Id))
            .Select(u => new UserSummaryResponse(u.Id, u.FullName, u.ProfilePicUrl))
            .ToListAsync(cancellationToken);

    public Task<bool> ExistsAsync(Guid id, CancellationToken cancellationToken) =>
        Users.AnyAsync(u => u.Id == id, cancellationToken);

    public Task<bool> EmailExistsAsync(string normalizedEmail, CancellationToken cancellationToken) =>
        Users.AnyAsync(u => u.Email == normalizedEmail, cancellationToken);

    public async Task<IReadOnlyList<UserSummaryResponse>> SearchAsync(
        string term, Guid excludeUserId, int limit, CancellationToken cancellationToken)
    {
        var pattern = $"%{EscapeLikePattern(term)}%";
        var email = term.ToLowerInvariant();

        return await Users
            .Where(u => u.Id != excludeUserId
                        && (EF.Functions.ILike(u.FullName, pattern, @"\") || u.Email == email))
            .OrderBy(u => u.FullName)
            .ThenBy(u => u.Id)
            .Take(limit)
            .Select(u => new UserSummaryResponse(u.Id, u.FullName, u.ProfilePicUrl))
            .ToListAsync(cancellationToken);
    }

    public void Add(User user) => dbContext.Users.Add(user);

    private static string EscapeLikePattern(string value) =>
        value.Replace(@"\", @"\\").Replace("%", @"\%").Replace("_", @"\_");
}
