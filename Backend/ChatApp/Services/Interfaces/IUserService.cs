using ChatApp.Models.DTOs;

namespace ChatApp.Services.Interfaces;

public interface IUserService
{
    Task<UserProfileResponse> GetProfileAsync(Guid userId, CancellationToken cancellationToken);
    Task<UserSummaryResponse> GetSummaryAsync(Guid userId, CancellationToken cancellationToken);
    Task<UserProfileResponse> UpdateProfileAsync(Guid userId, UpdateProfileForm form, CancellationToken cancellationToken);
    Task<IReadOnlyList<UserSummaryResponse>> SearchAsync(
        Guid currentUserId, string query, int limit, CancellationToken cancellationToken);
}
