using System.Security.Claims;
using Microsoft.IdentityModel.JsonWebTokens;

namespace ChatApp.Common;

public static class ClaimsPrincipalExtensions
{
    /// <summary>Returns the authenticated user's id from the token's <c>sub</c> claim.</summary>
    public static Guid GetUserId(this ClaimsPrincipal principal) =>
        Guid.TryParse(principal.FindFirstValue(JwtRegisteredClaimNames.Sub), out var userId)
            ? userId
            : throw new UnauthorizedException("The access token does not identify a user.");
}
