using ChatApp.Common;
using ChatApp.Models;
using ChatApp.Models.DTOs;
using ChatApp.Repositories.Interfaces;
using ChatApp.Services.Interfaces;

namespace ChatApp.Services;

public sealed class UserService(
    IUserRepository users,
    IUnitOfWork unitOfWork,
    IImageStorage imageStorage) : IUserService
{
    private const string UserNotFound = "User not found.";

    public async Task<UserProfileResponse> GetProfileAsync(Guid userId, CancellationToken cancellationToken) =>
        await users.GetProfileAsync(userId, cancellationToken) ?? throw new NotFoundException(UserNotFound);

    public async Task<UserSummaryResponse> GetSummaryAsync(Guid userId, CancellationToken cancellationToken) =>
        await users.GetSummaryAsync(userId, cancellationToken) ?? throw new NotFoundException(UserNotFound);

    public async Task<UserProfileResponse> UpdateProfileAsync(
        Guid userId, UpdateProfileForm form, CancellationToken cancellationToken)
    {
        var fullName = form.FullName?.Trim();
        if (fullName is null && form.ProfilePic is null)
            throw new BadRequestException("Provide a full name, a profile picture, or both.");
        if (fullName is { Length: 0 })
            throw new BadRequestException("Full name must not be blank.");

        var user = await users.GetForUpdateAsync(userId, cancellationToken)
                   ?? throw new NotFoundException(UserNotFound);

        if (fullName is not null)
            user.FullName = fullName;

        StoredImage? uploaded = null;
        var previousPublicId = user.ProfilePicPublicId;

        if (form.ProfilePic is not null)
        {
            uploaded = await imageStorage.UploadAsync(form.ProfilePic, ImageFolders.ProfilePictures, cancellationToken);
            user.ProfilePicUrl = uploaded.Url;
            user.ProfilePicPublicId = uploaded.PublicId;
        }

        try
        {
            await unitOfWork.SaveChangesAsync(cancellationToken);
        }
        catch when (uploaded is not null)
        {
            await imageStorage.TryDeleteAsync(uploaded.PublicId, CancellationToken.None);
            throw;
        }

        if (uploaded is not null && previousPublicId is not null)
            await imageStorage.TryDeleteAsync(previousPublicId, CancellationToken.None);

        return user.ToProfileResponse();
    }

    public async Task<IReadOnlyList<UserSummaryResponse>> SearchAsync(
        Guid currentUserId, string query, int limit, CancellationToken cancellationToken)
    {
        var term = query.Trim();
        if (term.Length < ValidationLimits.SearchQueryMinLength)
        {
            throw new BadRequestException(
                $"Search query must be at least {ValidationLimits.SearchQueryMinLength} characters.");
        }

        return await users.SearchAsync(term, currentUserId, Math.Clamp(limit, 1, 50), cancellationToken);
    }
}
