using Orvyx.Models.DTOs;
using Orvyx.Models.Entities;

namespace Orvyx.Models;

public static class Mappings
{
    public static UserProfileResponse ToProfileResponse(this User user) =>
        new(user.Id, user.Email, user.FullName, user.ProfilePicUrl, user.CreatedAt);

    public static MessageResponse ToResponse(this Message message) =>
        new(message.Id, message.SenderId, message.ReceiverId, message.Text, message.ImageUrl, message.CreatedAt);
}
