using Orvyx.Models.DTOs;

namespace Orvyx.Services.Interfaces;

public sealed record AuthResult(
    UserProfileResponse User,
    string AccessToken,
    DateTime AccessTokenExpiresAt,
    string RefreshToken,
    DateTime RefreshTokenExpiresAt,
    bool Persistent)
{
    public AuthResponse ToResponse() => new(User, AccessToken, AccessTokenExpiresAt);
}

public interface IAuthService
{
    Task<AuthResult> RegisterAsync(RegisterRequest request, CancellationToken cancellationToken);
    Task<AuthResult> LoginAsync(LoginRequest request, CancellationToken cancellationToken);

    /// <summary>Rotates the refresh token. Reusing a rotated token revokes the whole session.</summary>
    Task<AuthResult> RefreshAsync(string? refreshToken, CancellationToken cancellationToken);

    Task LogoutAsync(string? refreshToken, CancellationToken cancellationToken);
}
