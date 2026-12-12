using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Orvyx.Data.Migrations
{
    /// <inheritdoc />
    public partial class AddRefreshTokenPersistent : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<bool>(
                name: "persistent",
                schema: "orvyx",
                table: "refresh_tokens",
                type: "boolean",
                nullable: false,
                defaultValue: true);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropColumn(
                name: "persistent",
                schema: "orvyx",
                table: "refresh_tokens");
        }
    }
}
